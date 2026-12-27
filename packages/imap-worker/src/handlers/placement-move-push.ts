import type { MailboxItem } from "@remit/data-ports";
import { MessageMutation, MessageSyncStatus } from "@remit/domain-enums";
import {
	awaitsMoveBetween,
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isMessageGoneFromOpenMailbox,
	MailboxCursorPausedError,
	type MailFinder,
	mailFinderFor,
	resolveExhaustedPlacementMoveFailure,
	restoreSourcePlacement,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { PlacementMovePushEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { requestSearch } from "./departed-message.js";
import { keepFolder } from "./keep-folder.js";
import {
	buildThreadMessageMoveUpdate,
	emitMailboxResync,
	emitMoveResync,
} from "./message-move.js";
import { searchDepartedMail } from "./search-departed-mail.js";
import { ownUidOf } from "./second-row.js";

interface MoveOutcome {
	kind: "moved" | "departed" | "trycreate" | "unproven";
	newUid?: number;
}

/**
 * Attempt the IMAP MOVE.
 *
 * Takes two connection handles rather than one: `sourceConnection` and
 * `destinationConnection` wrap the SAME underlying connection but are each
 * cursor-guarded (#1272) against their OWN mailbox — a `guardConnectionCursor`
 * wrap binds `openBox` checks to whichever ONE mailbox snapshot it was built
 * with, so verifying at the destination must never run through the source's
 * guard (it would compare the destination's served UIDVALIDITY against the
 * source's stored one and misfire).
 *
 * - `moved` with a `newUid` — confirmed, either via COPYUID or (see below)
 *   an explicit destination verification.
 * - `trycreate` — the destination mailbox doesn't exist yet; the caller
 *   creates it and retries.
 * - `departed` — confirmed absent from BOTH source and destination.
 * - `unproven` — gone from the source, and nothing proves whether the
 *   destination holds it. As with `departed`, the caller gives the row back and
 *   has every folder asked.
 * - Any other case throws (propagates for SQS retry, or as
 *   `MailboxCursorPausedError` for the caller's cursor-pause handling) —
 *   including an UNCONFIRMED move (no COPYUID, or an explicit "not
 *   found"/NONEXISTENT from the server) whose message is still sitting at
 *   the source. A MOVE that resolves without a uidMap entry on a
 *   non-UIDPLUS server is a plausible SUCCESS, not evidence the message is
 *   gone (PR #1289 review finding 2). `departed` is only returned once BOTH
 *   {@link isMessageGoneFromOpenMailbox} confirms the message absent from the
 *   source AND a destination search for the mail misses — a FETCH returning no
 *   row does not, on its own, confirm anything.
 */
const attemptMove = async (
	sourceConnection: IImapConnection,
	destinationConnection: IImapConnection,
	source: MailboxItem,
	destination: MailboxItem,
	uid: number,
	findMail: MailFinder,
): Promise<MoveOutcome> => {
	await sourceConnection.openBox(source.fullPath, false);

	const resolved = await sourceConnection
		.moveMessages([uid], destination.fullPath)
		.then((result) => ({ ok: true as const, newUid: result.uidMap.get(uid) }))
		.catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("TRYCREATE")) {
				return { ok: false as const, trycreate: true as const };
			}
			if (message.includes("not found") || message.includes("NONEXISTENT")) {
				return { ok: false as const, trycreate: false as const };
			}
			throw error;
		});

	if (resolved.ok && resolved.newUid) {
		return { kind: "moved", newUid: resolved.newUid };
	}
	if (!resolved.ok && resolved.trycreate) {
		return { kind: "trycreate" };
	}

	// Unconfirmed: either no COPYUID entry, or the server explicitly claimed
	// "not found" — never trust either without independent verification. The
	// source is asked first: while it holds the mail the MOVE did not happen, and
	// every hit at the destination is an older copy of the same mail (#1122).
	await sourceConnection.openBox(source.fullPath, true, true);
	if (!(await isMessageGoneFromOpenMailbox(sourceConnection, uid))) {
		throw new Error(
			"Placement move unresolved (unconfirmed, still present at source) — retrying",
		);
	}

	return findAtDestination(destinationConnection, destination, findMail);
};

const findAtDestination = async (
	connection: IImapConnection,
	destination: MailboxItem,
	findMail: MailFinder,
): Promise<MoveOutcome> => {
	const search = await findMail(connection, destination);
	switch (search.kind) {
		case "Found":
			return { kind: "moved", newUid: search.uid };
		case "Absent":
			return { kind: "departed" };
		default:
			return { kind: "unproven" };
	}
};

/**
 * Handle PLACEMENT_MOVE_PUSH events (issue #1271, epic #1281). Drains ONE
 * pending placement-move marker: resolves the UID fresh from the Message row
 * (never trusts a captured value — invariant 1), pushes the IMAP MOVE, and
 * clears the marker ONLY on confirmed success. Every precedence rule (epic
 * invariant 2) is enforced here:
 * - Pending Remit move wins on location: nothing in this handler ever
 *   corrects `message.mailboxId` back toward the source — a resync elsewhere
 *   (message-sync.ts) never overwrites an existing row's `mailboxId` either
 *   (create-only-if-not-exists semantics), so the local move is never undone.
 * - A NEWER local action superseding this marker (drop without pushing) —
 *   see the `message.mailboxId !== marker.destinationMailboxId` check below.
 * - A mail that another program took supersedes the marker entirely: the row
 *   goes back to its source as given up, the marker is dropped, and a push
 *   without a marker looks for the mail ({@link searchDepartedMail}).
 *
 * Cursor-guarded (#1272, epic #1281 invariant 5): both the source and
 * destination mailbox are checked for a non-`normal` `cursorState` before
 * connecting, and the connection is wrapped per-mailbox via
 * `guardConnectionCursor` so no stored UID touches the server while either
 * mailbox's axis is being rebuilt. A trip pauses the push (routine, no
 * alarm) — the marker stays durable and pushes again on the next event.
 */
export const handlePlacementMovePush = async (
	event: PlacementMovePushEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const emit = emitFrom(ctx);
	const {
		account: accountService,
		address: addressService,
		mailbox: mailboxService,
		mailboxSpecialUse: mailboxSpecialUseService,
		message: messageService,
		threadMessage: threadMessageService,
		placementMove: markerService,
		storage: storageService,
		secrets,
	} = ctx.client;

	const { accountId, accountConfigId, messageId } = event;

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}
	if (isAccountDeleted(account, log)) {
		return;
	}

	// An event about a folder has nothing to do with the marker of one of its mails.
	const marker = event.departedFrom
		? undefined
		: await markerService.find(messageId);
	if (!marker) {
		await searchDepartedMail(event, ctx, account, receiveCount);
		return;
	}

	// The folders before the row, as in MESSAGE_MOVE: a row read after a normal
	// folder never carries a UID from before a cursor rebuild.
	const [source, destination] = await Promise.all([
		findMailboxRow(mailboxService, accountId, marker.sourceMailboxId),
		findMailboxRow(mailboxService, accountId, marker.destinationMailboxId),
	]);
	const message = await messageService.get(messageId);
	let { uid } = message;
	const placementRead = {
		status: message.status,
		mailboxId: message.mailboxId,
		uid,
	};

	// A newer local action (drag-and-drop move, auto-moved Undo) already
	// changed the message's location away from what this marker still
	// promises — that later intent wins locally. Drop the now-stale marker
	// without touching IMAP. An earlier attempt that gave the row back and stopped
	// before it dropped the marker looks the same, and still owes the search.
	if (message.mailboxId !== marker.destinationMailboxId) {
		await markerService.delete(messageId);
		log.info(
			{
				messageId,
				accountId,
				markerDestination: marker.destinationMailboxId,
				currentMailboxId: message.mailboxId,
			},
			"Placement move superseded by a newer local action; marker dropped without pushing",
		);
		await searchDepartedMail(event, ctx, account, receiveCount);
		return;
	}

	// The move settled and only its marker is left. The row's UID is one of the
	// destination now, and at the source it names another mail.
	if (
		!awaitsMoveBetween(
			message,
			marker.sourceMailboxId,
			marker.destinationMailboxId,
		)
	) {
		await markerService.delete(messageId);
		log.info(
			{ messageId, accountId, uid },
			"Placement move already settled; marker dropped without pushing",
		);
		return;
	}

	// The filing was cut off before it marked its push as queued, so it may not
	// have got to the addresses either.
	if (marker.state === "pending") {
		await addressService.reconcileJunkOnlyForMessage(
			messageId,
			await mailboxSpecialUseService.resolveJunkRolesForConfig(accountConfigId),
		);
	}

	// The worker has picked up the event and is about to actually attempt the
	// IMAP MOVE — advance the state engine (pending/queued -> processing).
	// Idempotent to call again on a redelivered event (a prior attempt that
	// died mid-flight already left it here).
	await markerService.updateState(messageId, "processing");

	/**
	 * A folder of this move is gone, so the row goes back to where it stood. When
	 * that is the folder that is gone, a sync finds the row by its mail, as in
	 * MESSAGE_MOVE. When the destination is gone, an earlier attempt can have moved
	 * the mail. The sync of the source finds that out by the UID, and a row without
	 * one is searched for.
	 */
	const settleFolderGone = async (
		gone: "source" | "destination",
	): Promise<void> => {
		const isToBeSearched = gone === "destination" && uid === 0;
		await keepFolder(mailboxService, accountId, marker.sourceMailboxId);
		await restoreSourcePlacement(
			{ messageService },
			{
				messageId,
				sourceMailboxId: marker.sourceMailboxId,
				uid,
				// The search for all mail of a folder that is gone takes this one in.
				syncStatus: isToBeSearched
					? MessageSyncStatus.failed
					: MessageSyncStatus.synced,
				abandonedMutation: MessageMutation.none,
				expected: placementRead,
			},
		);
		await markerService.delete(messageId);
		log.error(
			{
				alert: "placement_move_mailbox_unreachable",
				messageId,
				accountId,
				sourceMailboxId: marker.sourceMailboxId,
				destinationMailboxId: marker.destinationMailboxId,
			},
			`Placement move not pushed: its ${gone} folder is gone; the row was handed back to its source`,
		);
		if (isToBeSearched) await requestSearch(emit, account, messageId);
		else await tellChangeUndone(ctx.client, account);
		await emitMailboxResync(emit, {
			accountId,
			mailboxId:
				gone === "source"
					? marker.destinationMailboxId
					: marker.sourceMailboxId,
		});
	};

	if (source.kind === "gone") {
		await settleFolderGone("source");
		return;
	}
	if (destination.kind === "gone") {
		await settleFolderGone("destination");
		return;
	}
	const sourceMailbox = source.mailbox;
	const destinationMailbox = destination.mailbox;

	// Cheap frugal skip (epic #1281 invariant 6): either mailbox already known
	// paused never even borrows a connection. Optimization only — the
	// guardConnectionCursor wraps below are the structural guarantee (#1272).
	if (
		isCursorRebuildNeeded(sourceMailbox.cursorState) ||
		isCursorRebuildNeeded(destinationMailbox.cursorState)
	) {
		log.info(
			{
				messageId,
				accountId,
				sourceCursorState: sourceMailbox.cursorState,
				destinationCursorState: destinationMailbox.cursorState,
			},
			"Mailbox cursor not normal; pausing outbound placement-move push this round",
		);
		return;
	}

	const findMail = mailFinderFor(
		{ messageService, storageService, log },
		account,
		messageId,
	);

	const resync = (): Promise<void> =>
		emitMoveResync(emit, {
			accountId,
			sourceMailboxId: marker.sourceMailboxId,
			destinationMailboxId: marker.destinationMailboxId,
		});

	const settleMoved = async (newUid: number): Promise<void> => {
		await messageService.updateUid(
			messageId,
			newUid,
			marker.destinationMailboxId,
		);

		const threadMessage = await threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		if (threadMessage) {
			const args = buildThreadMessageMoveUpdate(
				threadMessage,
				newUid,
				marker.destinationMailboxId,
			);
			await threadMessageService.update(
				threadMessage.accountConfigId,
				threadMessage.threadMessageId,
				args.set,
				{ composites: args.composites },
			);
		}

		// Confirmed IMAP acknowledgement — the "processed" terminal state.
		// Deleted immediately rather than persisted first (epic invariant
		// 4: no lingering row once the move is no longer pending) — clears
		// ONLY here, never on attempt (the defect issue #1271 fixes).
		await markerService.delete(messageId);

		log.info(
			{
				messageId,
				accountId,
				oldUid: uid,
				newUid,
				destination: destinationMailbox.fullPath,
			},
			"Placement move confirmed on IMAP; marker cleared",
		);

		await resync();
	};

	/**
	 * The mail is not where this move left it. The row goes back before the marker
	 * goes: the marker is what says the move still owed the server a push. The row
	 * names no abandoned mutation, because the user asked for none.
	 */
	const giveBack = async (): Promise<void> => {
		await keepFolder(mailboxService, accountId, marker.sourceMailboxId);
		await restoreSourcePlacement(
			{ messageService },
			{
				messageId,
				sourceMailboxId: marker.sourceMailboxId,
				uid,
				syncStatus: MessageSyncStatus.failed,
				abandonedMutation: MessageMutation.none,
			},
		);
		await markerService.delete(messageId);
		await resync();
	};

	/** Settles a mail that has left its source; a job of its own asks the other folders. */
	const settleDeparted = async (outcome: MoveOutcome): Promise<void> => {
		if (outcome.kind === "moved") {
			await settleMoved(outcome.newUid as number);
			return;
		}
		if (outcome.kind === "unproven") {
			log.error(
				{ alert: "placement_move_unproven", messageId, accountId, uid },
				"Nothing proves whether the destination of a placement move holds this mail",
			);
		}
		await giveBack();
		log.info(
			{ messageId, accountId, uid },
			"Placement move given up: the message left its source; every folder is asked for it next",
		);
		await requestSearch(emit, account, messageId);
	};

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const scope = pool.borrow(account, credentials);

			await scope
				.getConnection()
				.then(async (rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5).
					// Two independently-scoped wraps around the SAME connection — see
					// the attemptMove doc comment for why one guard per mailbox matters.
					const sourceConnection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						sourceMailbox,
					);
					const destinationConnection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						destinationMailbox,
					);

					uid = await ownUidOf(
						{
							ctx,
							account,
							mailbox: sourceMailbox,
							connection: sourceConnection,
						},
						message,
						"Move",
					);

					// No other row of the mail has a UID that the server confirms, so there is
					// no command to send.
					if (uid === 0) {
						await settleDeparted({ kind: "unproven" });
						return;
					}

					const outcome = await attemptMove(
						sourceConnection,
						destinationConnection,
						sourceMailbox,
						destinationMailbox,
						uid,
						findMail,
					);

					if (outcome.kind === "trycreate") {
						await destinationConnection.createMailbox(
							destinationMailbox.fullPath,
						);
						throw new Error(
							`Destination mailbox ${destinationMailbox.fullPath} did not exist; created, retrying`,
						);
					}

					await settleDeparted(outcome);
				})
				.catch(async (error: unknown) => {
					// Expected pause (epic #1281 invariant 3), not a fault: ack and
					// skip rather than propagating into SQS retry/DLQ. The marker
					// stays durable; the push resumes once the mailbox returns to
					// normal (driven by the next PLACEMENT_MOVE_PUSH for this message,
					// or the surviving-marker re-enqueue in PlacementMoveService).
					if (error instanceof MailboxCursorPausedError) {
						log.info(
							{ messageId, accountId, cursorState: error.state },
							"UIDVALIDITY changed; mailbox cursor tripped, pausing outbound placement-move push",
						);
						return;
					}

					if (receiveCount < config.attempts.placementMove) {
						// Transient push failure — expected (connections drop). No alarm;
						// SQS redelivery retries from the still-durable marker.
						throw error;
					}

					// Redelivery budget exhausted: resolve into exactly one of the two
					// terminal outcomes (epic invariant 3) instead of dead-lettering
					// with no diagnosis.
					await keepFolder(mailboxService, accountId, marker.sourceMailboxId);
					const { outcome } = await resolveExhaustedPlacementMoveFailure(
						{ markerService, messageService, log },
						{
							accountId,
							accountConfigId,
							messageId,
							uid,
							sourceMailboxId: marker.sourceMailboxId,
							sourceMailboxPath: sourceMailbox.fullPath,
							getConnection: scope.getConnection,
						},
					);

					if (outcome === "departed") {
						await settleDeparted(
							await findAtDestination(
								await scope.getConnection(),
								destinationMailbox,
								findMail,
							),
						);
						return;
					}

					// Terminal and never re-thrown, so the handler-outcome series
					// records this record as a success. Counted here or it is invisible.
					metrics.imapFailure("PLACEMENT_MOVE_EXHAUSTED", "other", 1);
					log.error(
						{ error: error instanceof Error ? error.message : String(error) },
						"Placement move retry exhausted; message still exists at its source",
					);
					// Terminal — never re-thrown, so the caller acks either way.
				})
				.finally(() => scope.release());
		},
	);
};
