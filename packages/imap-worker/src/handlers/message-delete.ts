import type {
	MailboxItem,
	MessageItem,
	PlacementPredicate,
} from "@remit/data-ports";
import {
	isAcceptedSchemaVersion,
	PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
} from "@remit/data-ports/mutation-events";
import { isGoneOnceErasedFrom } from "@remit/data-ports/virtual-copy";
import {
	MailboxCursorState,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	awaitsMoveBetween,
	awaitsOwnErase,
	buildThreadMessageTrashUpdate,
	ExpungeRefusedError,
	guardConnectionCursor,
	type IImapConnection,
	isBeingErased,
	isCursorRebuildNeeded,
	isGivenBack,
	isMessageGoneFromOpenMailbox,
	isRefused,
	isStoredMailAt,
	MailboxCursorPausedError,
	mailFinderFor,
	OtherMailMarkedError,
	REFUSED_SYNC_STATUS,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { MessageDeleteEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { requestSearch } from "./departed-message.js";
import { claimForErase, holdAgainstMoves } from "./erase-claim.js";
import { giveBackDelete } from "./give-back-delete.js";
import { keepFolder } from "./keep-folder.js";
import {
	emitMailboxResync,
	emitMoveResync,
	type PausedPlacement,
	probePausedPlacement,
} from "./message-move.js";
import { gatherRows, ownUidOf } from "./second-row.js";

interface Folders {
	source: MailboxItem;
	readonly destination: MailboxItem | undefined;
}

/**
 * Handle MESSAGE_DELETE events.
 * Either moves to Trash (IMAP MOVE) or permanently deletes (IMAP DELETE).
 *
 * Only a delete that the server gave no answer to is retried, because the other
 * jobs of the account wait behind it. When the `config.attempts.messageDelete`
 * budget is spent, the row settles where the server has the mail (issue #980).
 */
export const handleMessageDelete = async (
	event: MessageDeleteEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const emit = emitFrom(ctx);
	const {
		account: accountService,
		message: messageService,
		threadMessage: threadMessageService,
		mailbox: mailboxService,
		storage: storageService,
		secrets,
	} = ctx.client;

	const { accountId, messageId, mailboxId, operation, destinationMailboxId } =
		event;

	log.info(
		{ event: event.type, accountId, messageId, mailboxId, operation },
		"Handling event",
	);

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}

	if (isAccountDeleted(account, log)) {
		return;
	}

	// The folder before the row, as in MESSAGE_MOVE: a row read after a normal
	// folder never carries a UID from before a cursor rebuild.
	const source = await findMailboxRow(mailboxService, accountId, mailboxId);
	const [message] = await messageService.get([messageId]);

	// The row is gone — a permanent delete that already ran, or a
	// reconciliation path that removed it. Nothing left to delete; ack.
	if (!message) {
		log.warn(
			{ accountId, messageId, operation },
			"Skipping MESSAGE_DELETE: message row no longer exists",
		);
		return;
	}

	// This delete already settled. The guard asks for the state THIS delete
	// wrote, the way MESSAGE_MOVE and MESSAGE_COPY ask for theirs: a move to
	// Trash records `moving`, a permanent delete records `deleting`, and a row
	// in the other one is a different mutation's work that this handler must
	// not read as its own to finish.
	//
	// Without it a lost SQS acknowledgement re-runs the delete against a uid
	// the source no longer holds, exhausts, and lets the terminal resolver
	// read the source's honest "gone" as grounds to delete rows that are
	// correct — taking spamReport, classificationState, category and the Undo
	// target's `originalMailboxId` with them, none of which the resync
	// re-projection can rebuild.
	// An operation this build does not recognise gets no verdict here: it falls
	// through to `abandonDelete` below, which is the designed refusal. Skipping
	// it as "already settled" would swallow the very event the refusal exists to
	// report. So does a move to Trash that names no Trash.
	//
	// Empty Trash marks its rows `deleting` too, so a permanent delete asks for
	// its own mark, at the folder and uid it was asked for: a newer delete of the
	// same message has its own event. A cursor rebuild since gave the row another
	// uid, and the checks below then give the mail back at that one. A folder that
	// is gone can't say whether it was rebuilt first. One queued by
	// the release before this mark existed carries no UIDVALIDITY, and its mark
	// reads as Empty Trash's.
	let { uid } = message;
	const isRenumbered =
		event.uidValidity !== undefined &&
		(source.kind === "gone" ||
			isCursorRebuildNeeded(source.mailbox.cursorState) ||
			source.mailbox.uidValidity !== event.uidValidity);
	const ownErase = {
		status: MessageStatus.deleting,
		abandonedMutation:
			event.uidValidity === undefined
				? MessageMutation.none
				: MessageMutation.delete,
		mailboxId,
		uid: isRenumbered ? uid : event.uid,
	};
	/**
	 * What the row must still say when this delete settles it (R3). A row that was
	 * claimed for the erase is `synced`, so no give-up takes it back: the erase may
	 * have left. `eraseAnswered` lifts that once the server has said that the mail
	 * is not at its uid, or that it may not be erased.
	 */
	let outstanding: PlacementPredicate =
		operation === "permanent_delete"
			? {
					...ownErase,
					syncStatus: [MessageSyncStatus.pending, MessageSyncStatus.failed],
				}
			: { status: [MessageStatus.moving, MessageStatus.deleting], uid };
	const eraseAnswered = (): void => {
		if (operation === "permanent_delete") outstanding = ownErase;
	};
	const isOutstanding =
		operation === "move_to_trash"
			? awaitsMoveBetween(
					message,
					mailboxId,
					destinationMailboxId ?? message.mailboxId,
				)
			: operation === "permanent_delete"
				? message.status === ownErase.status &&
					message.abandonedMutation === ownErase.abandonedMutation &&
					message.mailboxId === mailboxId &&
					uid === ownErase.uid
				: true;
	// As in MESSAGE_MOVE: an earlier attempt gave the row back, and may have
	// stopped before it asked for the search or told the app.
	if (
		message.abandonedMutation === MessageMutation.delete &&
		message.mailboxId === mailboxId
	) {
		if (isGivenBack(message)) {
			await requestSearch(emit, account, messageId, {
				isErase: operation === "permanent_delete",
			});
			return;
		}
		if (isRefused(message)) {
			await tellChangeUndone(ctx.client, account);
			return;
		}
	}

	if (!isOutstanding) {
		log.info(
			{
				accountId,
				messageId,
				operation,
				uid: message.uid,
				status: message.status,
				syncStatus: message.syncStatus,
			},
			"Skipping MESSAGE_DELETE: the row no longer carries the mutation this event was enqueued for",
		);
		return;
	}

	const mailDeps = { messageService, storageService, log };
	const findMail = mailFinderFor(mailDeps, account, messageId);

	/**
	 * Re-read the folders this delete touched. A move to trash has two; a
	 * permanent delete has only the source, and it is owed one just as much:
	 * the mail may have left it, and only a sync says where it is. SYNC_MESSAGES
	 * on a mailbox whose cursor is not normal routes to the rebuild, which lists
	 * a row again that had lost its place (`message-sync.ts`).
	 */
	const emitSettleResync = async (): Promise<void> => {
		if (destinationMailboxId) {
			await emitMoveResync(emit, {
				accountId,
				sourceMailboxId: mailboxId,
				destinationMailboxId,
			});
			return;
		}
		await emitMailboxResync(emit, { accountId, mailboxId });
	};

	/**
	 * Undo the optimistic local delete, for every reason this handler has to
	 * give one up, and say so exactly once. The verdict differs — a refused
	 * event is a failure the row carries, a paused cursor is a mutation the
	 * server never heard of — but the way back is one rule,
	 * {@link giveBackDelete}.
	 *
	 * `alert` is a refusal or a placement the server never settled, both of
	 * which an operator adjudicates. `metric` is the routine pause the guard doc
	 * calls never-a-fault: the user's delete was silently dropped, worth
	 * counting and not worth waking anyone for.
	 *
	 * `next` is what the app hears it from: this hand-back, or the end of the
	 * search that asks the other folders where the mail is.
	 */
	const handBackDelete = async (
		syncStatus: MessageItem["syncStatus"],
		signal: { alert: string } | { metric: string },
		reason: string,
		next: "TellApp" | "Search" = "TellApp",
	): Promise<void> => {
		if (operation !== "permanent_delete") {
			await keepFolder(mailboxService, accountId, mailboxId);
		}
		const outcome = await giveBackDelete(ctx.client, {
			accountId,
			accountConfigId: account.accountConfigId,
			messageId,
			mailboxId,
			uid,
			expected: outstanding,
			syncStatus,
		});

		const context = {
			...signal,
			accountId,
			messageId,
			uid,
			mailboxId,
			operation,
			receiveCount,
			reason,
			outcome,
		};
		const summary =
			"Delete given up; the local rows were settled without the server";
		if ("alert" in signal) {
			log.error(context, summary);
		} else {
			log.warn(context, summary);
		}

		if (outcome === "superseded") return;
		if (next === "TellApp") {
			await tellChangeUndone(ctx.client, account);
			return;
		}
		await requestSearch(emit, account, messageId, {
			isErase: operation === "permanent_delete",
		});
	};

	// Only an operation that explicitly says so destroys mail. The event is
	// `JSON.parse`d and cast in the queue handler with no validation, so a
	// missing, misspelled or future field must abandon the delete — the
	// "anything that is not move_to_trash is an expunge" inference is the same
	// one that destroyed mail in the service, and an unrecoverable EXPUNGE is
	// not a default. Abandoning hands the row back where the server still has
	// it: an invisible failure on a row the user cannot see is the shape of the
	// incident this whole change is about. The row says that it was
	// refused, and not `failed`, which a redelivery follows (R3), because
	// the product refused something the user asked for and nothing is coming.
	const abandonDelete = (reason: string, alert: string): Promise<void> =>
		handBackDelete(REFUSED_SYNC_STATUS, { alert }, reason);

	/**
	 * Trash is gone, and an earlier attempt can have moved the mail before that. So
	 * the search says whether the mail left, and the row waits for its answer.
	 */
	const giveUpWithoutTrash = (reason: string, alert: string): Promise<void> =>
		handBackDelete(MessageSyncStatus.failed, { alert }, reason, "Search");

	/**
	 * Give up a delete without touching the mail: it goes back to its folder and
	 * shows there as not deleted. Where it is by now is for sync to say, or for the
	 * search when it left its folder (R2, reconcile).
	 */
	const refuseDelete = async (
		metric: string,
		reason: string,
		next?: "Search",
	): Promise<void> => {
		await handBackDelete(
			next ? MessageSyncStatus.failed : REFUSED_SYNC_STATUS,
			{ metric },
			reason,
			next,
		);
		await emitSettleResync();
	};

	/** The other rows of the mail, claimed together with this one. */
	const claimMail = async (
		connection: IImapConnection,
	): Promise<MessageItem[] | "NotOurs" | "NotOneMail" | "Needed"> => {
		const rows = (
			await messageService.listAllInOrLeaving(mailboxId, uid)
		).filter((row) => uidMailboxIdOf(row) === mailboxId);
		const own = rows.find((row) => row.messageId === messageId);
		if (!own || !awaitsOwnErase(own)) return "NotOurs";
		// The person chose only their own row. Every other row needs the same proof
		// before this job marks it.
		for (const row of rows) {
			if (awaitsOwnErase(row)) continue;
			const isThisMail = await isStoredMailAt(
				mailDeps,
				account,
				row.messageId,
				connection,
				uid,
			);
			if (isThisMail !== "Yes") return "NotOneMail";
		}
		const held = [own];
		const markedHere: MessageItem[] = [];
		for (const row of rows) {
			if (row === own) continue;
			const holding = await holdAgainstMoves(messageService, row, mailboxId);
			if (!holding) break;
			held.push(holding);
			if (holding !== row) markedHere.push(holding);
		}
		const claimed =
			held.length === rows.length
				? await claimForErase(messageService, accountId, mailboxId, held)
				: [];
		if (claimed.some((row) => row.messageId === messageId)) {
			return claimed.filter((row) => row.messageId !== messageId);
		}
		await giveBackOthers(markedHere);
		return "Needed";
	};

	/** Nothing is erased, so the other rows of the mail are as before. */
	const giveBackOthers = async (
		others: readonly MessageItem[],
	): Promise<void> => {
		for (const other of others) {
			await messageService.transitionPlacement(
				other.messageId,
				{
					status: MessageStatus.deleting,
					syncStatus: other.syncStatus,
					abandonedMutation: other.abandonedMutation,
					mailboxId,
					uid,
				},
				{
					status: MessageStatus.active,
					syncStatus: MessageSyncStatus.synced,
					abandonedMutation: MessageMutation.none,
					listedAt: { mailboxId, uid },
				},
			);
		}
	};

	/**
	 * The mail is not at the uid any more. Another row can still stand for a mail
	 * elsewhere, so each is settled by a delete of its own.
	 */
	const settleOthers = async (
		others: readonly MessageItem[],
		uidValidity: number,
	): Promise<void> => {
		for (const other of others) {
			const erase: Omit<MessageDeleteEvent, "eventId" | "timestamp"> = {
				type: "MESSAGE_DELETE",
				schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
				accountId,
				messageId: other.messageId,
				mailboxId,
				uid,
				operation: "permanent_delete",
				uidValidity,
			};
			await emit(erase);
		}
	};

	const settleTrashMoveConfirmed = async (
		newUid: number,
		trashMailboxId: string,
	): Promise<void> => {
		await messageService.updateUid(messageId, newUid, trashMailboxId);

		const threadMessage = await threadMessageService.findByMessageId(
			account.accountConfigId,
			messageId,
		);
		if (threadMessage) {
			const args = buildThreadMessageTrashUpdate(
				threadMessage,
				newUid,
				trashMailboxId,
			);
			await threadMessageService.update(
				threadMessage.accountConfigId,
				threadMessage.threadMessageId,
				args.set,
				{ composites: args.composites },
			);
		}

		log.info({ messageId, newUid }, "Message moved to trash");
	};

	/**
	 * Settle the optimistic local delete when a paused cursor stops this round
	 * from issuing it. Acking on the optimistic row strands it: nothing
	 * re-enqueues a MESSAGE_DELETE, and the cursor rebuild matches rows by
	 * `(accountConfigId, mailboxId)`, so it never even sees a move-to-trash row
	 * that already names Trash (issue #1203).
	 *
	 * The delete therefore reconciles rather than waits (R2,
	 * docs/architecture/imap-mutations.md): the row is settled onto whichever
	 * pair the server can be shown to hold, and the resync plus the source's own
	 * cursor rebuild are its repair path.
	 *
	 * Undoing the local write claims nothing about the server only where the
	 * command provably never left. `commandIssued` says what this round did;
	 * `receiveCount` adds what an earlier one may have done and lost with its
	 * connection. Where either says the server may have been asked, it is
	 * asked again — {@link probePausedPlacement}, on the unguarded handle. A
	 * permanent delete has no second folder to ask: its row goes back on the
	 * source as not deleted, unless it was claimed and the erase may have left.
	 */
	const settlePausedDelete = async (
		getRawConnection: () => Promise<IImapConnection>,
		commandIssued: boolean,
		folders: Folders,
	): Promise<void> => {
		if (operation === "permanent_delete") {
			await refuseDelete(
				"message_delete_dropped_on_pause",
				"source mailbox cursor paused",
			);
			return;
		}

		const mayHaveIssued = commandIssued || receiveCount > 1;
		const isProbeableTrashMove =
			mayHaveIssued &&
			operation === "move_to_trash" &&
			folders.destination !== undefined;

		const placement: PausedPlacement = isProbeableTrashMove
			? await probePausedPlacement(await getRawConnection(), {
					findMail,
					source: folders.source,
					destination: folders.destination,
				})
			: { kind: "at-source" };

		// Settling an unproven sighting in Trash hands Empty Trash a stranger's uid.
		// The row goes back on the source pair as refused: that is the set
		// the source's own cursor rebuild walks and adjudicates by envelope, which
		// is the reconcile path (R2) Trash — not paused, no rebuild coming — does
		// not have.
		if (placement.kind === "unproven") {
			await handBackDelete(
				REFUSED_SYNC_STATUS,
				{ alert: "message_delete_paused_placement_unproven" },
				placement.reason,
			);
		} else {
			// `gone` lands here with `at-source`: the source pair is the set the
			// rebuild walks, and a row it cannot match against a fresh envelope
			// snapshot is one it has searched for.
			await handBackDelete(
				MessageSyncStatus.synced,
				{ metric: "message_delete_dropped_on_pause" },
				`source mailbox cursor paused, placement ${placement.kind}`,
			);
		}

		await emitSettleResync();
	};

	/**
	 * Settle a move to Trash that the server did not confirm, by asking it where
	 * the mail is. The answer ends the job, for the reasons `settleUnconfirmed` of
	 * MESSAGE_MOVE gives: the source first and selected again, then Trash, and with
	 * the mail in neither a search outside the account's line.
	 *
	 * It takes the guarded handle for the source and the raw one for Trash: a
	 * `guardConnectionCursor` wrap checks every `openBox` against the snapshot of
	 * the source it was built with.
	 */
	const settleUnconfirmedTrashMove = async (
		connection: IImapConnection,
		rawConnection: IImapConnection,
		sourceMailboxPath: string,
		trash: MailboxItem,
	): Promise<void> => {
		await connection.openBox(sourceMailboxPath, true, true);
		if (!(await isMessageGoneFromOpenMailbox(connection, uid))) {
			metrics.imapFailure("MESSAGE_DELETE_EXHAUSTED", "other", 1);
			await abandonDelete(
				"the server did not move the message to Trash; it is still at its source",
				"message_delete_failed",
			);
			await emitSettleResync();
			return;
		}

		const search = await findMail(rawConnection, trash);
		if (search.kind === "Found") {
			await settleTrashMoveConfirmed(search.uid, trash.mailboxId);
			return;
		}
		await handBackDelete(
			MessageSyncStatus.failed,
			search.kind === "Absent"
				? { metric: "message_delete_departed" }
				: { alert: "message_delete_unproven" },
			"the message left its source, and Trash does not show it",
			"Search",
		);
		await emitSettleResync();
	};

	// As in MESSAGE_MOVE: the row goes back to where it stood, and a sync finds it by
	// its mail. A folder that is gone is also the server's answer to an erase that
	// began, because its uid names no mail any more.
	if (source.kind === "gone") {
		eraseAnswered();
		await handBackDelete(
			MessageSyncStatus.failed,
			{ metric: "message_delete_source_gone" },
			"source mailbox no longer exists (deleted)",
		);
		if (destinationMailboxId) {
			await emitMailboxResync(emit, {
				accountId,
				mailboxId: destinationMailboxId,
			});
		}
		return;
	}

	if (!isAcceptedSchemaVersion(event.schemaVersion)) {
		await abandonDelete(
			"Refused to delete: event was minted under an unknown contract",
			"message_delete_unknown_schema_version",
		);
		return;
	}

	if (operation === "permanent_delete" && event.uidValidity === undefined) {
		await handBackDelete(
			REFUSED_SYNC_STATUS,
			{ metric: "message_delete_unidentifiable" },
			"the event names no UIDVALIDITY, so its uid names no mail",
		);
		return;
	}

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const mailbox = source.mailbox;

			const destination =
				operation === "move_to_trash" && destinationMailboxId !== undefined
					? await findMailboxRow(
							mailboxService,
							accountId,
							destinationMailboxId,
						)
					: undefined;
			if (destination?.kind === "gone") {
				await giveUpWithoutTrash(
					"Refused to delete: the destination mailbox no longer exists (deleted)",
					"message_delete_destination_gone",
				);
				await emitMailboxResync(emit, { accountId, mailboxId });
				return;
			}

			const mailboxPath = mailbox.fullPath;
			const destinationMailboxPath = destination?.mailbox.fullPath;
			const folders: Folders = {
				source: mailbox,
				destination: destination?.mailbox,
			};

			const scope = pool.borrow(account, credentials);

			// What the source answers WRITES a placement, so it has to be asked
			// through the same UIDVALIDITY choke point every other outbound operation
			// goes through. An unguarded probe on a folder that was deleted and
			// recreated finds whatever the server has renumbered onto this uid, reads
			// it as "still at source", and binds the row to a stranger the next
			// permanent delete would expunge.
			const getGuardedConnection = async (): Promise<IImapConnection> =>
				guardConnectionCursor(
					await scope.getConnection(),
					{ mailboxService },
					accountId,
					mailbox,
				);

			const settlePaused = (commandIssued: boolean): Promise<void> =>
				settlePausedDelete(scope.getConnection, commandIssued, folders);

			// Flipped the instant the MOVE leaves, so every settle downstream of it
			// knows the server was asked.
			let commandIssued = false;

			// Cheap frugal skip (epic #1281 invariant 6): a mailbox already known
			// paused never opens a connection on a first delivery. Optimization
			// only — the guardConnectionCursor openBox wrap below is the structural
			// guarantee.
			if (isCursorRebuildNeeded(mailbox.cursorState)) {
				log.info(
					{ accountId, messageId, mailboxId },
					"Mailbox cursor not normal; pausing outbound delete this round and settling the row against the server",
				);
				await settlePaused(false).finally(() => scope.release());
				return;
			}

			await scope
				.getConnection()
				.then(async (rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5):
					// a fresh mismatch trips the mailbox and throws once the SELECT
					// reveals it. The delete stays applied locally either way.
					const connection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						mailbox,
					);
					const box = await connection.openBox(mailboxPath, false, true);
					if (operation === "move_to_trash") {
						uid = await ownUidOf(
							{ ctx, account, mailbox, connection },
							message,
							"Move",
						);
						outstanding = { ...outstanding, uid };
					}

					if (
						operation !== "move_to_trash" &&
						operation !== "permanent_delete"
					) {
						await abandonDelete(
							"Refused to delete: event carries an unrecognized operation",
							"message_delete_unknown_operation",
						);
					} else if (
						operation === "move_to_trash" &&
						(!destination || !destinationMailboxPath || !destinationMailboxId)
					) {
						// Defence in depth. `MessageMoveService` always sets both fields,
						// so nothing mints such an event today; the guard exists so that
						// a future producer that forgets one cannot reach the expunge.
						await abandonDelete(
							"Refused to delete: move to trash carries no destination mailbox",
							"message_delete_missing_destination",
						);
					} else if (uid === 0) {
						// A cursor rebuild could not tell which mail is the row's own, so no
						// command can name it, and no erase that began can reach it.
						eraseAnswered();
						await refuseDelete(
							"message_delete_without_uid",
							"a cursor rebuild left the row without a UID",
							"Search",
						);
					} else if (
						operation === "move_to_trash" &&
						destination &&
						destinationMailboxPath &&
						destinationMailboxId
					) {
						// Move to Trash
						commandIssued = true;
						const result = await connection.moveMessages(
							[uid],
							destinationMailboxPath,
						);

						// UIDPLUS is an extension. A server without it answers a
						// perfectly successful MOVE with no COPYUID entry, so an empty
						// map is UNCONFIRMED, never evidence the move failed: the server
						// is asked before any verdict, exactly as `handleMessageMove` and
						// `attemptMove` do (issues #979, #665). A probe that fails is no
						// answer, and goes to the redelivery below.
						const copyUid = result.uidMap.get(uid);
						if (copyUid) {
							await settleTrashMoveConfirmed(copyUid, destinationMailboxId);
							return;
						}
						await settleUnconfirmedTrashMove(
							connection,
							rawConnection,
							mailboxPath,
							destination.mailbox,
						);
					} else {
						// Permanent delete.
						if (box.uidvalidity !== event.uidValidity) {
							await refuseDelete(
								"message_delete_uidvalidity_mismatch",
								"the folder's UIDVALIDITY is not the one this delete was asked for under",
							);
							return;
						}

						// An earlier renumbering can have left the row a uid that some other
						// mail has now, and a FETCH can lose its answer (#408). Only the
						// user's own mail at this uid allows the erase. Only a SEARCH says
						// the uid is gone. Anything else is for a rebuild.
						const isOwnMail = await isStoredMailAt(
							mailDeps,
							account,
							messageId,
							connection,
							uid,
						);
						// A row that is claimed already passed the checks of the job that
						// began this erase. Empty Trash compares only the envelope.
						const isUnproven = isOwnMail === "Unrecognisable";
						const isConfirmedMail =
							isOwnMail === "Yes" || (isUnproven && isBeingErased(message));
						const hasLeft =
							!isConfirmedMail &&
							(await isMessageGoneFromOpenMailbox(connection, uid));
						if (isUnproven && !isConfirmedMail && !hasLeft) {
							await refuseDelete(
								"message_delete_unidentifiable",
								"nothing Remit stored or could read tells the mail to erase from another",
							);
							return;
						}
						const refuseAndRebuild = async (reason: string): Promise<void> => {
							await mailboxService.update(accountId, mailboxId, {
								cursorState: MailboxCursorState.cursor_invalid,
							});
							await refuseDelete("message_delete_mail_not_confirmed", reason);
						};
						if (!isConfirmedMail && !hasLeft) {
							await refuseAndRebuild(
								"the server did not show the confirmed mail at this uid",
							);
							return;
						}

						// Read before the erase: a read that fails after it would give back
						// a mail that was erased.
						const leavesForGood = isGoneOnceErasedFrom(
							source.mailbox,
							await mailboxService.listAllByAccount(accountId),
						);

						// Claimed right before the expunge (R3), with every other row of the
						// mail: an older split left some mails two rows. Reconciles, never
						// waits (R2): a mail that is on its way to another folder, or that a
						// copy is still to be made from, is given back as not deleted.
						const others: MessageItem[] = [];
						if (isConfirmedMail) {
							const { neededUids } = await gatherRows(
								{ ctx, account, mailbox, connection },
								messageId,
							);
							const claim = neededUids.has(uid)
								? "Needed"
								: await claimMail(connection);
							if (claim === "NotOurs") {
								log.info(
									{ accountId, messageId, mailboxId, uid },
									"Erased nothing: the row stopped waiting for this delete",
								);
								return;
							}
							if (claim === "NotOneMail") {
								await refuseAndRebuild(
									"the server did not show that every row at this uid is this mail",
								);
								return;
							}
							if (claim === "Needed") {
								await refuseDelete(
									"message_delete_still_needed",
									"another row of this mail or a copy of it still needs the mail",
								);
								return;
							}
							others.push(...claim);
						}

						const { erased, unmarked } = await connection
							.deleteMessages(isConfirmedMail ? [uid] : [])
							.catch(async (error: unknown) => {
								if (error instanceof ExpungeRefusedError) {
									eraseAnswered();
									await giveBackOthers(others);
								}
								throw error;
							});
						eraseAnswered();
						if (erased.length === 0) {
							await refuseDelete(
								"message_delete_left_folder",
								"the message left the folder its delete was confirmed for",
								"Search",
							);
							await settleOthers(others, box.uidvalidity);
							return;
						}

						// A mail that was marked can be in the folder a client copied it to. An
						// erase that is finished here may be of a mail nobody recognised.
						const isGone =
							isOwnMail === "Yes" && leavesForGood && unmarked.length > 0;
						// An Empty Trash that saw the mail gone can have given the row back.
						const localRowsRemoved = await messageService.deleteIfPlacement(
							messageId,
							{
								status: [MessageStatus.deleting, MessageStatus.active],
								mailboxId,
								uid,
							},
							isGone ? "Gone" : "MayReturn",
						);
						log.info(
							{ messageId, localRowsRemoved },
							"Message permanently deleted",
						);
						await settleOthers(others, box.uidvalidity);
					}
				})
				.catch(async (error: unknown) => {
					if (error instanceof MailboxCursorPausedError) {
						log.info(
							{ accountId, messageId, mailboxId, cursorState: error.state },
							"Mailbox cursor not normal; pausing outbound delete this round and settling the row against the server",
						);
						await settlePaused(commandIssued);
						return;
					}

					if (error instanceof OtherMailMarkedError) {
						await refuseDelete(
							"message_delete_other_mail_marked",
							error.message,
						);
						return;
					}

					const errorMessage =
						error instanceof Error ? error.message : String(error);

					// TRYCREATE — the destination this event names is not on the
					// server. Creating it would resurrect an empty `Trash` beside the
					// real one and hand the name-hint rule two folders to choose
					// between; the folder picker offers the ones that exist instead.
					if (errorMessage.includes("TRYCREATE") && destinationMailboxPath) {
						await giveUpWithoutTrash(
							"Refused to delete: the destination mailbox does not exist on the server",
							"message_delete_destination_missing",
						);
						return;
					}

					if (receiveCount < config.attempts.messageDelete) {
						// Transient failure — connections drop. No alarm; redelivery
						// retries, and `failed` marks the row unsettled meanwhile. It is
						// not a terminal signal: only the resolver below settles anything.
						await messageService.transitionPlacement(messageId, outstanding, {
							syncStatus: MessageSyncStatus.failed,
						});
						throw error;
					}

					// Budget exhausted. A permanent delete that failed says nothing about
					// where the mail is, so the row stays and shows as not deleted. A sync
					// asks for the mail when the folder misses it. A refusal is an answer.
					if (operation === "permanent_delete" || !destination) {
						metrics.imapFailure("MESSAGE_DELETE_EXHAUSTED", "other", 1);
						await handBackDelete(
							error instanceof ExpungeRefusedError
								? REFUSED_SYNC_STATUS
								: MessageSyncStatus.failed,
							{ alert: "message_delete_failed" },
							`Delete retry exhausted: ${errorMessage}`,
						);
						await emitSettleResync();
						return;
					}

					// Asked here as well, because a MOVE that throws never reaches the
					// question above. A server that can't be asked throws.
					const isPaused = await settleUnconfirmedTrashMove(
						await getGuardedConnection(),
						await scope.getConnection(),
						mailboxPath,
						destination.mailbox,
					).then(
						() => false,
						(settleError: unknown) => {
							if (settleError instanceof MailboxCursorPausedError) return true;
							throw settleError;
						},
					);
					// A folder whose UIDVALIDITY has moved settles nothing by UID. The
					// paused settle asks for the mail itself.
					if (isPaused) await settlePaused(commandIssued);
					log.error(
						{
							accountId,
							messageId,
							uid,
							mailboxPath,
							isPaused,
							error: errorMessage,
						},
						"Delete retry exhausted; settled into a terminal outcome",
					);
				})
				.finally(() => scope.release());
		},
	);
};
