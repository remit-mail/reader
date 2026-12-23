import type { MessageItem } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import { isAcceptedSchemaVersion } from "@remit/data-ports/mutation-events";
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
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import type { ProcessContext } from "../context.js";
import type { EmptyTrashEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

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

	// `emptyTrash` marks every row in the folder `deleting` + `isDeleted` before
	// enqueueing, so any row this expunge does not carry through is hidden from
	// every listing with nothing else to unhide it: no sync clears it, a repeat
	// Empty Trash skips it again, and listings filter `isDeleted`. Handing it
	// back is right whichever way it got left behind — mail already gone from
	// the server becomes visible and the next cursor rebuild reconciles it, and
	// an unsettled move is rewritten by its own MESSAGE_DELETE. Not `failed`:
	// the mail is intact, and saying otherwise about a whole folder is a lie.
	const handBackMarkedRows = async (
		rows: readonly MessageItem[],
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
					syncStatus: MessageSyncStatus.synced,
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

	const abandonEmptyTrash = async (
		reason: string,
		alert: string,
		context: Record<string, unknown> = {},
	): Promise<void> => {
		log.error({ alert, accountId, trashMailboxId, ...context }, reason);
		await handBackMarkedRows(
			await messageService.listAllByMailbox(trashMailboxId),
		);
	};

	if (!isAcceptedSchemaVersion(event.schemaVersion)) {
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

					// The server's list first, then the rows: a mail that reaches Trash
					// after the SEARCH is not erased, and one that leaves it after the
					// SEARCH is known here as leaving.
					const onServer = await connection.search(["ALL"]);
					const rows = await messageService.listAllInOrLeaving(trashMailboxId);

					// Reconciles, never waits (imap-mutations R2). A mail the user took
					// out of Trash is still here on the server until its move has run,
					// and that move may only run after this returns. So its uid is
					// spared, and its own move settles it. A move that gave up since the
					// press put its row back in Trash without this Empty Trash's mark:
					// the user did not see that mail here when they pressed, so it stays
					// too, until they empty Trash again.
					const takenOut = rows.filter(
						(message) =>
							message.mailboxId !== trashMailboxId ||
							(message.status === MessageStatus.active &&
								message.originalMailboxId === trashMailboxId),
					);
					const spared = new Set(takenOut.map((message) => message.uid));

					// A cursor rebuild could not tell which mail this one is, so nothing
					// here can say which uid to spare.
					if (spared.has(0)) {
						await abandonEmptyTrash(
							"Abandoned empty trash: a mail on its way out of Trash has no uid",
							"empty_trash_departing_mail_unknown",
						);
						return;
					}

					// What is erased on the server and what is removed locally is decided
					// here, before the expunge, so no mail is erased whose row the sweep
					// then declines to remove (issue #1230).
					//
					// `uidMailboxIdOf`, not the placement binding, as in `emptyTrash`: a
					// row whose move into Trash has not settled carries the SOURCE
					// folder's uid, and matching it here would answer for another mail.
					const erasable = new Set(onServer);
					const inTrash = rows.filter(
						(message) => message.mailboxId === trashMailboxId,
					);
					const swept: MessageItem[] = [];
					for (const message of inTrash) {
						if (uidMailboxIdOf(message) !== trashMailboxId) continue;
						if (!erasable.has(message.uid) || spared.has(message.uid)) continue;

						// `emptyTrash` did not mark this row: the mail reached Trash since.
						// Nothing holds an unmarked row, so it is claimed before its mail is
						// erased (R3). A lost claim means the user just moved it out.
						const claimed =
							message.status === MessageStatus.active
								? await messageService.transitionPlacement(
										message.messageId,
										{
											status: MessageStatus.active,
											mailboxId: message.mailboxId,
											uid: message.uid,
										},
										{
											status: MessageStatus.deleting,
											syncStatus: MessageSyncStatus.pending,
											abandonedMutation: MessageMutation.none,
										},
									)
								: message;
						if (claimed) swept.push(claimed);
						else spared.add(message.uid);
					}

					// A row on its way INTO Trash spares the number it borrowed only where
					// no swept row owns it: sparing it there would strand the mail that
					// does.
					const sweptUids = new Set(swept.map((message) => message.uid));
					for (const { uid } of inTrash) {
						if (!sweptUids.has(uid)) spared.add(uid);
					}
					const uids = onServer.filter((uid) => !spared.has(uid));

					if (uids.length > 0) {
						await connection.deleteMessages(uids);
						log.info(
							{ count: uids.length, spared: onServer.length - uids.length },
							"Deleted messages from IMAP trash",
						);
					}

					const sweptIds = new Set(swept.map((message) => message.messageId));
					const deletedCount = swept.length;

					await messageService.deleteMany([...sweptIds]);

					// Everything this sweep did not carry through is still marked for a
					// deletion that will never come: mail another client already
					// emptied, a redelivery finishing a partial sweep, and a row whose uid
					// the sweep would not bind. All of them must come back rather than sit
					// invisible — the last one especially, since nothing else is coming to
					// clear its mark, and a row hidden in a folder it never left is worse
					// than one the next sync re-projects.
					const revertedCount = await handBackMarkedRows(
						inTrash.filter((message) => !sweptIds.has(message.messageId)),
					);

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
							"Abandoned empty trash: the mail server refused to erase the mail",
							"empty_trash_refused",
						);
						return;
					}
					throw error;
				})
				.finally(() => scope.release());
		},
	);
};
