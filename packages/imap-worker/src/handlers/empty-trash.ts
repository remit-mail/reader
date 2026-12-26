import type { MessageItem, PlacementTransitionInput } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import {
	CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
	isAcceptedEmptyTrashVersion,
} from "@remit/data-ports/mutation-events";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	ExpungeRefusedError,
	guardConnectionCursor,
	isCursorRebuildNeeded,
	MailboxCursorPausedError,
	sourcesOfWaitingCopies,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import type { EmptyTrashEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

type HandedBackAs = Pick<
	PlacementTransitionInput,
	"syncStatus" | "abandonedMutation"
>;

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
	// hand-back shows them again. A refusal gives them all back. A sweep gives a
	// row back only when the server no longer has its mail in Trash: another sweep
	// may be erasing on the mark of any other row. Such a row keeps its mark, and
	// after an hour the scheduler has it given back. Not `failed`: the mail is
	// intact, and saying otherwise about a whole folder is a lie.
	const handBackMarkedRows = async (
		rows: readonly MessageItem[],
		handedBackAs: HandedBackAs = { syncStatus: MessageSyncStatus.synced },
	): Promise<number> => {
		let revertedCount = 0;
		for (const message of rows) {
			if (message.status !== MessageStatus.deleting) continue;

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
			// declare a mutation settled that nobody confirmed. A row that a
			// permanent delete marked is that delete's to settle.
			const restored = await messageService.transitionPlacement(
				message.messageId,
				{
					status: MessageStatus.deleting,
					abandonedMutation: MessageMutation.none,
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
	 * The row, held against a move, or nothing when the user took its mail out.
	 * The press marked what stood in Trash, and no move takes a marked row. Any
	 * other row came after it and is claimed here, unless the user confirmed only
	 * what was marked.
	 */
	const hold = async (
		message: MessageItem,
	): Promise<MessageItem | undefined> => {
		if (message.mailboxId !== trashMailboxId) return undefined;
		if (message.status !== MessageStatus.active) return message;
		if (event.schemaVersion === CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION) {
			return undefined;
		}
		// Its move out gave up, so it was not in Trash at the press.
		if (message.originalMailboxId === trashMailboxId) return undefined;
		// Lost when the user took the mail out since the read, also when that move
		// has given up by now.
		return messageService.transitionPlacement(
			message.messageId,
			{
				status: MessageStatus.active,
				mailboxId: message.mailboxId,
				uid: message.uid,
				originalMailboxId: message.originalMailboxId ?? null,
			},
			{
				status: MessageStatus.deleting,
				syncStatus: MessageSyncStatus.pending,
				abandonedMutation: MessageMutation.none,
			},
		);
	};

	const abandonEmptyTrash = async (
		reason: string,
		alert: string,
		context: Record<string, unknown> = {},
		handedBackAs?: HandedBackAs,
	): Promise<void> => {
		log.error({ alert, accountId, trashMailboxId, ...context }, reason);
		await handBackMarkedRows(
			await messageService.listAllByMailbox(trashMailboxId),
			handedBackAs,
		);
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
					const rows = await messageService.listAllInOrLeaving(trashMailboxId);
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

					const onServer = new Set(await connection.search(["ALL"]));

					// Reconciles, never waits (imap-mutations R2). A uid is erased only
					// when this sweep holds every row that names it: an older split left
					// some mails two rows, and the user can take one of them out.
					const awaited = await sourcesOfWaitingCopies(
						messageService,
						accountId,
						rows.map(({ messageId }) => messageId),
					);
					const held: MessageItem[] = [];
					const spared = new Set<number>();
					const notOnServer: MessageItem[] = [];
					for (const message of rows) {
						// A row whose move INTO Trash has not settled carries a uid of the
						// folder it left, and here that number names another mail.
						if (
							uidMailboxIdOf(message) !== trashMailboxId ||
							!onServer.has(message.uid)
						) {
							if (message.mailboxId === trashMailboxId) {
								notOnServer.push(message);
							}
							continue;
						}
						const holding = awaited.has(message.messageId)
							? undefined
							: await hold(message);
						if (holding) held.push(holding);
						else spared.add(message.uid);
					}
					// Asked again now that every row is marked: from here on a copy of
					// one is refused.
					const copied = await sourcesOfWaitingCopies(
						messageService,
						accountId,
						held.map(({ messageId }) => messageId),
					);
					for (const { messageId, uid } of held) {
						if (copied.has(messageId)) spared.add(uid);
					}
					const swept = held.filter(({ uid }) => !spared.has(uid));
					const uids = [...new Set(swept.map(({ uid }) => uid))];

					if (uids.length > 0) {
						await connection.deleteMessages(uids);
						log.info(
							{ count: uids.length, spared: onServer.size - uids.length },
							"Deleted messages from IMAP trash",
						);
					}

					const deletedCount = swept.length;
					await messageService.deleteMany(
						swept.map((message) => message.messageId),
					);

					// Nothing is written to a held row of a spared uid. The row that
					// spared it stands for the mail.
					const revertedCount = await handBackMarkedRows(notOnServer);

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
							{
								syncStatus: MessageSyncStatus.abandoned,
								abandonedMutation: MessageMutation.delete,
							},
						);
						await tellChangeUndone(ctx.client, account);
						return;
					}
					throw error;
				})
				.finally(() => scope.release());
		},
	);
};
