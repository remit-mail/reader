import type { MessageItem, PlacementTransitionInput } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import {
	CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
	isAcceptedEmptyTrashVersion,
} from "@remit/data-ports/mutation-events";
import { isGoneOnceErasedFrom } from "@remit/data-ports/virtual-copy";
import {
	MailboxCursorState,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	awaitsOwnErase,
	ExpungeRefusedError,
	guardConnectionCursor,
	isBeingErased,
	isCursorRebuildNeeded,
	MailboxCursorPausedError,
	mayBeErased,
	REFUSED_SYNC_STATUS,
	recognisedUids,
	sourcesOfWaitingCopies,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { EmptyTrashEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { requestSearch } from "./departed-message.js";
import { claimForErase, holdAgainstMoves } from "./erase-claim.js";
import { emitMailboxResync } from "./message-move.js";
import { gatherRows } from "./second-row.js";

type HandedBackAs = Pick<
	PlacementTransitionInput,
	"syncStatus" | "abandonedMutation"
>;

const UNTOUCHED: HandedBackAs = {
	syncStatus: MessageSyncStatus.synced,
	abandonedMutation: MessageMutation.none,
};

const NOT_DELETED: HandedBackAs = {
	syncStatus: REFUSED_SYNC_STATUS,
	abandonedMutation: MessageMutation.delete,
};

/** Shown as not deleted, until the search of a sync round has its answer. */
const NO_ANSWER_YET: HandedBackAs = {
	syncStatus: MessageSyncStatus.failed,
	abandonedMutation: MessageMutation.delete,
};

/** Listed as an ordinary mail, so that the sync rounds look for it as well. */
const MAYBE_ERASED: HandedBackAs = {
	syncStatus: MessageSyncStatus.synced,
	abandonedMutation: MessageMutation.delete,
};

/**
 * Handle EMPTY_TRASH events.
 * Permanently deletes all messages in the Trash mailbox.
 *
 * The only unrecoverable mutation reader issues, so the folder's identity is
 * confirmed here, on the connection that does the expunging: the role still
 * names this mailbox on confirmed evidence, and the UIDVALIDITY the SELECT
 * serves still matches the one the user consented to. Every refusal reverts
 * the optimistic local marks and acks — a throw would stall the account's FIFO
 * group behind an event no retry can fix (issues #287, #289, #290).
 */
export const handleEmptyTrash = async (
	event: EmptyTrashEvent,
	ctx: ProcessContext,
): Promise<void> => {
	const { log, pool } = ctx;
	const {
		account: accountService,
		message: messageService,
		threadMessage: threadMessageService,
		mailbox: mailboxService,
		mailboxSpecialUse: mailboxSpecialUseService,
		secrets,
	} = ctx.client;

	const { accountId, trashMailboxId } = event;

	log.info({ event: event.type, accountId, trashMailboxId }, "Handling event");

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}

	if (isAccountDeleted(account, log)) {
		return;
	}

	// `emptyTrash` hides the rows it marks, and until this event is done only a
	// hand-back shows them again. It loses to a sweep that has claimed the row to
	// erase its mail. A caller passes a claimed row only when the server has
	// answered: the mail is gone from Trash, or it may not be erased. Not
	// `failed`: the mail is intact, and saying otherwise about a whole folder is a
	// lie.
	const handBackMarkedRows = async (
		rows: readonly MessageItem[],
		handedBackAs = UNTOUCHED,
	): Promise<number> => {
		let revertedCount = 0;
		for (const message of rows) {
			if (message.status !== MessageStatus.deleting) continue;
			// The mark of a permanent delete is that delete's to settle.
			const isClaimed = isBeingErased(message);
			if (awaitsOwnErase(message) && !isClaimed) continue;

			// A message with no listing row has nothing to show again, so handing
			// it back would only leave a row that no list carries.
			const threadMessages = await threadMessageService.findAllByMessageId(
				account.accountConfigId,
				message.messageId,
			);
			if (threadMessages.length === 0) continue;

			// The hand-back is a transition off the row as this sweep read it
			// (imap-mutations R3), because the snapshot it walks holds nothing:
			// between the listing and here another lane can settle the row onto a
			// placement of its own, and writing `active` + `synced` over that would
			// declare a mutation settled that nobody confirmed.
			const restored = await messageService.transitionPlacement(
				message.messageId,
				{
					status: MessageStatus.deleting,
					...(isClaimed ? { syncStatus: message.syncStatus } : {}),
					abandonedMutation: message.abandonedMutation,
					mailboxId: message.mailboxId,
					uid: message.uid,
				},
				{
					status: MessageStatus.active,
					...handedBackAs,
					listedAt: { mailboxId: message.mailboxId, uid: message.uid },
				},
			);
			if (!restored) {
				log.info(
					{ accountId, messageId: message.messageId },
					"Empty Trash left a row alone: another mutation holds it",
				);
				continue;
			}
			revertedCount += 1;
		}
		return revertedCount;
	};

	/**
	 * The row, held against a move, or nothing when this sweep may not erase its
	 * mail. The press marked what stood in Trash. Any other row came after it and
	 * is marked here, unless the user confirmed only what was marked. One whose copy
	 * was given up since the press stays, because the user counted on the copy. A mail
	 * with a permanent delete of its own is that delete's to erase.
	 */
	const hold = async (
		message: MessageItem,
	): Promise<MessageItem | undefined> => {
		if (awaitsOwnErase(message) && !isBeingErased(message)) return undefined;
		if (
			message.status === MessageStatus.active &&
			(event.schemaVersion === CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION ||
				message.abandonedMutation === MessageMutation.copy)
		) {
			return undefined;
		}
		return holdAgainstMoves(messageService, message, trashMailboxId);
	};

	const abandonEmptyTrash = async (
		reason: string,
		alert: string,
		context: Record<string, unknown> = {},
		handedBackAs = UNTOUCHED,
	): Promise<void> => {
		log.error({ alert, accountId, trashMailboxId, ...context }, reason);
		const rows = await messageService.listAllByMailbox(trashMailboxId);
		await handBackMarkedRows(
			rows.filter((row) => !isBeingErased(row)),
			handedBackAs,
		);
		await tellChangeUndone(ctx.client, account);
	};

	if (!isAcceptedEmptyTrashVersion(event.schemaVersion)) {
		await abandonEmptyTrash(
			"Refused to empty trash: event was minted under an unknown contract",
			"empty_trash_unknown_schema_version",
			{ schemaVersion: event.schemaVersion },
		);
		return;
	}

	// The role can be re-appointed between consent and this run, and a queued
	// event then expunges the folder the user just stopped using as Trash.
	// Confirmed evidence only: what the user appointed, or what the server
	// flagged.
	const resolution = await mailboxSpecialUseService.resolveTrashRole(accountId);
	const trashGate = trashMailboxAt(resolution, "confirmed");
	if (!trashGate.allowed || trashGate.mailbox.mailboxId !== trashMailboxId) {
		await abandonEmptyTrash(
			"Refused to empty trash: this account's Trash is no longer that folder",
			"empty_trash_role_moved",
			{
				resolvedKind: resolution.kind,
				resolvedMailboxId: trashGate.allowed
					? trashGate.mailbox.mailboxId
					: undefined,
			},
		);
		return;
	}

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			// The Trash folder can be deleted between enqueue and this sync, leaving a
			// queued event pointing at a gone row. The lookup then throws
			// NotFoundError forever, and on the account's per-group FIFO that head
			// message stalls the whole pipeline (issues #287, #289, #290). A deleted
			// Trash makes the empty moot: ack with a WARN.
			const trash = await findMailboxRow(
				mailboxService,
				accountId,
				trashMailboxId,
			);
			if (trash.kind === "gone") {
				log.warn(
					{ accountId, mailboxId: trashMailboxId },
					"Skipping EMPTY_TRASH: mailbox no longer exists (deleted)",
				);
				return;
			}
			const mailbox = trash.mailbox;

			// A paused cursor is not a wait here: this return acks the event and
			// nothing re-issues it, so the marks have to come back or the folder
			// stays hidden forever. The user retries.
			if (isCursorRebuildNeeded(mailbox.cursorState)) {
				await abandonEmptyTrash(
					"Abandoned empty trash: mailbox cursor is not normal",
					"empty_trash_cursor_paused",
					{ cursorState: mailbox.cursorState },
				);
				return;
			}

			const scope = pool.borrow(account, credentials);

			await scope
				.getConnection()
				.then(async (rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5):
					// a fresh mismatch trips the mailbox and throws once the SELECT
					// reveals it.
					const connection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						mailbox,
					);
					// Before the SELECT, with the SEARCH after it: a row read here whose
					// uid the SEARCH does not return has a mail that left Trash for good.
					const read = await messageService.listAllInOrLeaving(trashMailboxId);
					const boxStatus = await connection.openBox(
						mailbox.fullPath,
						false,
						true,
					);

					// The path is not the folder. A third-party client that renames
					// Trash and creates a fresh one leaves this event pointing at a
					// path now served by a folder the user never consented to empty;
					// UIDVALIDITY is what tells them apart (RFC 9051 2.3.1.1).
					if (boxStatus.uidvalidity !== event.trashUidValidity) {
						await abandonEmptyTrash(
							"Refused to empty trash: the folder at this path is not the one the user emptied",
							"empty_trash_uidvalidity_mismatch",
							{
								servedUidValidity: boxStatus.uidvalidity,
								consentedUidValidity: event.trashUidValidity,
							},
						);
						return;
					}

					// Read before the erase: a read that fails after it would leave the
					// rows of mail that is gone.
					const leavesForGood = isGoneOnceErasedFrom(
						mailbox,
						await mailboxService.listAllByAccount(accountId),
					);
					const onServer = new Set(await connection.search(["ALL"]));

					const { gathered, neededUids } = await gatherRows(
						{ ctx, account, mailbox, connection },
						read.map(({ messageId }) => messageId),
					);
					const isGathered = new Set(gathered);
					const rows = [
						...read.filter(({ messageId }) => !isGathered.has(messageId)),
						...(await messageService.get(gathered)),
					];

					// Reconciles, never waits (imap-mutations R2). A uid is erased only
					// when this sweep holds every row that names it, which the claim
					// decides: an older split left some mails two rows, and the user can
					// take one of them out.
					const awaited = await sourcesOfWaitingCopies(
						messageService,
						accountId,
						rows.map(({ messageId }) => messageId),
					);
					const held: MessageItem[] = [];
					const notOnServer: MessageItem[] = [];
					const erasedBefore: MessageItem[] = [];
					const leftBefore: MessageItem[] = [];
					// No erase of Remit's took these, so a copy of one may get its labels.
					const isMarkedHere = (row: MessageItem): boolean =>
						row.status === MessageStatus.deleting && !awaitsOwnErase(row);
					for (const message of rows) {
						// A row whose move INTO Trash has not settled carries a uid of the
						// folder it left, and here that number names another mail.
						if (
							uidMailboxIdOf(message) !== trashMailboxId ||
							!onServer.has(message.uid)
						) {
							if (message.mailboxId === trashMailboxId) {
								// A row without a UID is for the rebuild that took it.
								const hasLeft =
									message.uid > 0 && uidMailboxIdOf(message) === trashMailboxId;
								if (hasLeft && mayBeErased(message)) erasedBefore.push(message);
								else if (hasLeft && isMarkedHere(message))
									leftBefore.push(message);
								else notOnServer.push(message);
							}
							continue;
						}
						const isNeeded =
							awaited.has(message.messageId) || neededUids.has(message.uid);
						const holding = isNeeded ? undefined : await hold(message);
						if (holding) held.push(holding);
					}
					// Read before the claim, so a read that fails leaves no claimed row.
					const { recognised, unproven } = await recognisedUids(
						messageService,
						account,
						connection,
						held,
					);
					// Nothing is written to a held row of a spared uid. The row that
					// spared it stands for the mail.
					const swept = await claimForErase(
						messageService,
						accountId,
						trashMailboxId,
						held.filter(({ uid }) => !unproven.has(uid)),
					);
					const uids = [...new Set(swept.map(({ uid }) => uid))];

					const { unmarked } = await connection
						.deleteMessages(uids)
						.catch(async (error: unknown) => {
							if (error instanceof ExpungeRefusedError) {
								await handBackMarkedRows(swept, NOT_DELETED);
							}
							throw error;
						});
					if (uids.length > 0) {
						log.info(
							{ count: uids.length, spared: onServer.size - uids.length },
							"Deleted messages from IMAP trash",
						);
					}

					// Another program can take a mail out of Trash after the SEARCH, or
					// have left only a marked original here. Sync then lists the mail
					// where it went.
					const gone = new Set(
						leavesForGood ? unmarked.filter((uid) => recognised.has(uid)) : [],
					);
					const isGone = ({ uid }: MessageItem): boolean => gone.has(uid);
					const deletedCount = swept.length;
					// Each only while it still stands here, as after a permanent delete.
					await messageService.deleteErased(
						trashMailboxId,
						swept.filter(isGone),
						"Gone",
					);
					await messageService.deleteErased(
						trashMailboxId,
						swept.filter((message) => !isGone(message)),
						"MayReturn",
					);

					// The claim doesn't say whether the erase left, and another program can
					// have taken the mail. So the search of every folder decides (R3). It is
					// the search of a sync round, so a later round finishes what it leaves.
					await handBackMarkedRows(erasedBefore, MAYBE_ERASED);
					await handBackMarkedRows(leftBefore, NO_ANSWER_YET);
					const [first] = [...erasedBefore, ...leftBefore];
					if (first) {
						await requestSearch(emitFrom(ctx), account, first.messageId, {
							departedFrom: trashMailboxId,
						});
					}

					const unprovenRows = held.filter(({ uid }) => unproven.has(uid));
					// These rows and the server don't agree. The rebuild gives each row its
					// own uid, and the user can empty Trash again. The folder is marked
					// before the rows go back, so no job starts from them.
					if (unprovenRows.length > 0) {
						await mailboxService.update(accountId, trashMailboxId, {
							cursorState: MailboxCursorState.cursor_invalid,
						});
					}
					const revertedCount = await handBackMarkedRows([
						...notOnServer,
						...unprovenRows,
					]);
					if (unprovenRows.length > 0) {
						await emitMailboxResync(emitFrom(ctx), {
							accountId,
							mailboxId: trashMailboxId,
						});
						await tellChangeUndone(ctx.client, account);
					}

					log.info(
						{ accountId, deletedCount, revertedCount },
						"Trash emptied successfully",
					);
				})
				.catch(async (error: unknown) => {
					if (error instanceof MailboxCursorPausedError) {
						await abandonEmptyTrash(
							"Abandoned empty trash: mailbox cursor is not normal",
							"empty_trash_cursor_paused",
							{ cursorState: error.state },
						);
						return;
					}
					if (error instanceof ExpungeRefusedError) {
						await abandonEmptyTrash(
							"Abandoned empty trash: the mail server would not erase the mail",
							"empty_trash_refused",
							{ error: error.message },
							NOT_DELETED,
						);
						return;
					}
					throw error;
				})
				.finally(() => scope.release());
		},
	);
};
