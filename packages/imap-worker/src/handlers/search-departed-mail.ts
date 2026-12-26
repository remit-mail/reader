import type { AccountItem, MessageItem } from "@remit/data-ports";
import { MessageStatus, MessageSyncStatus } from "@remit/domain-enums";
import {
	guardConnectionCursor,
	isFolderMutationInFlight,
	isGivenBack,
	isMessageGoneFromOpenMailbox,
	MailboxCursorPausedError,
	mailFinderFor,
} from "@remit/mailbox-service";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { SyncMessageBodyEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { messageSyncServiceFor } from "../message-sync-service.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { type AskServer, whereaboutsOf } from "./departed-message.js";
import { emitMailboxResync } from "./message-move.js";

/**
 * Looks for the mail of a row that was given back, because its move or delete
 * found the mail in neither folder. Another program took it, and only the server
 * can say whether it is somewhere else or gone.
 *
 * It reconciles (imap-mutations R2) and holds nothing up: it is not in the
 * account's line, and it gives the connection back after each folder. It writes
 * only while the row stands as it was given back, so sync, or a new move of the
 * same mail, wins.
 *
 * The row goes only when every folder said "no" and none got mail meanwhile, and
 * never in the first attempt: a server's search can run behind its mail. It also
 * stays while it has labels and another row lists a copy. Without labels it goes,
 * but as a mail that may return, so the answers to its invitations stay. In every
 * other case the row stays and shows as not moved or not deleted.
 */
export const searchDepartedMail = async (
	messageId: string,
	ctx: ProcessContext,
	account: AccountItem,
	receiveCount: number,
): Promise<void> => {
	const { log, config } = ctx;
	const [message] = await ctx.client.message.get([messageId]);

	if (!message || !isGivenBack(message) || message.uid === 0) {
		// The attempt before this one can have stopped between its write and the
		// notice. An app that reads once too often shows nothing wrong.
		if (receiveCount > 1) await tellChangeUndone(ctx.client, account);
		log.info(
			{ messageId, accountId: account.accountId },
			"No pending placement move and no given-back row; nothing to do",
		);
		return;
	}

	await withOAuthLifecycle(
		buildLifecycleDeps(ctx.client.secrets, ctx.client.account, ctx.oauth),
		account,
		log,
		(credentials) => {
			const ask: AskServer = (question) => {
				const scope = ctx.pool.borrow(account, credentials);
				return scope
					.getConnection()
					.then(question)
					.finally(() => scope.release());
			};
			return search(message, ctx, account, receiveCount, ask);
		},
	).catch(async (error: unknown) => {
		if (error instanceof MailboxCursorPausedError) {
			log.info(
				{ messageId, cursorState: error.state },
				"Search for a departed mail stopped: a folder is being renumbered, and that settles its rows",
			);
			return;
		}
		if (receiveCount >= config.attempts.placementMove) {
			await tellChangeUndone(ctx.client, account);
		}
		throw error;
	});
	await tellChangeUndone(ctx.client, account);
};

const search = async (
	message: MessageItem,
	ctx: ProcessContext,
	account: AccountItem,
	receiveCount: number,
	ask: AskServer,
): Promise<void> => {
	const { log } = ctx;
	const {
		mailbox: mailboxService,
		message: messageService,
		messageLabel: messageLabelService,
		storage: storageService,
	} = ctx.client;
	const { accountId } = account;
	const { messageId, mailboxId, uid } = message;
	const emit = emitFrom(ctx);

	const source = await findMailboxRow(mailboxService, accountId, mailboxId);
	if (source.kind === "gone") return;
	const hasLeft = await ask(async (connection) => {
		const guarded = guardConnectionCursor(
			connection,
			{ mailboxService },
			accountId,
			source.mailbox,
		);
		await guarded.openBox(source.mailbox.fullPath, true, true);
		return isMessageGoneFromOpenMailbox(guarded, uid);
	});
	if (!hasLeft) return;

	const findMail = mailFinderFor(
		{ messageService, storageService, log },
		account,
		messageId,
	);
	const found = await whereaboutsOf(
		{ ask, mailboxService, findMail },
		accountId,
		"GoOn",
	);

	if (found.kind === "InDoubt") {
		log.info(
			{ metric: "departed_mail_in_doubt", accountId, messageId },
			"Departed mail not found, and nothing proves that it is gone; the row stays",
		);
		return;
	}

	if (found.kind === "Nowhere") {
		if (receiveCount === 1) {
			throw new Error(
				`No folder holds message ${messageId}; asking once more before its row goes`,
			);
		}
		// The copy may be this mail, listed before it left its folder, and it doesn't
		// have the labels of this row.
		const labels = found.hasCopy
			? await messageLabelService.listByMessageId(messageId)
			: [];
		if (labels.length > 0) {
			log.info(
				{ metric: "departed_mail_has_copy", accountId, messageId },
				"Departed mail not found, but another row lists a copy without its labels; the row stays",
			);
			return;
		}
		const removed = await messageService.deleteIfPlacement(
			messageId,
			{
				status: MessageStatus.active,
				syncStatus: MessageSyncStatus.abandoned,
				mailboxId,
				uid,
			},
			found.hasCopy ? "MayReturn" : "Gone",
		);
		log.info(
			{ metric: "departed_mail_gone", accountId, messageId, removed },
			"No folder on the server holds the mail; its row was removed",
		);
		return;
	}

	if (!found.mailbox) {
		await emit({ type: "SYNC_MAILBOXES", accountId });
		throw new Error(
			`Message ${messageId} is in a folder without a row; trying again after a folder sync`,
		);
	}
	const foundIn = found.mailbox.mailboxId;

	// Sync writes under the same lock, and so do two searches: asked again inside
	// it, a mail that another row took meanwhile is no longer an answer.
	const follow = async (): Promise<boolean> => {
		const mailbox = await mailboxService.get(accountId, foundIn);
		if (isFolderMutationInFlight(mailbox)) {
			throw new Error(`Folder ${foundIn} is being changed; trying again`);
		}
		return ask(async (connection) => {
			const guarded = guardConnectionCursor(
				connection,
				{ mailboxService },
				accountId,
				mailbox,
			);
			await guarded.openBox(mailbox.fullPath, true, true);
			const mail = await findMail(guarded, mailbox);
			if (mail.kind !== "Found") {
				throw new Error(
					`Message ${messageId} left folder ${foundIn} during the search; trying again`,
				);
			}
			return messageSyncServiceFor(ctx, account, guarded).followMove(
				account,
				mailbox,
				message,
				mail.uid,
			);
		});
	};
	const { executed, result: hasFollowed } =
		await ctx.client.mailboxLock.withMailboxLock(
			foundIn,
			"SYNC_MESSAGES",
			accountId,
			follow,
		);
	if (!executed) {
		throw new Error(`Folder ${foundIn} is being synced; trying again`);
	}
	log.info(
		{
			metric: "departed_mail_found",
			accountId,
			messageId,
			mailboxId: foundIn,
			hasFollowed,
		},
		"Departed mail found in another folder; its row follows unless it changed meanwhile",
	);
	if (!hasFollowed) return;

	// A sync of this folder that met the lock was skipped.
	await emitMailboxResync(emit, { accountId, mailboxId: foundIn });
	if (!message.bodyStorageKey) {
		const event: Omit<SyncMessageBodyEvent, "eventId" | "timestamp"> = {
			type: "SYNC_MESSAGE_BODY",
			accountId,
			mailboxId: foundIn,
			messageIds: [messageId],
		};
		await emit(event);
	}
};
