import { isNotFoundError } from "@remit/data-ports/errors";
import {
	FlagRefusedError,
	guardConnectionCursor,
	MailboxCursorPausedError,
	MailLeftFolderError,
	RefusedForNowError,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { BorrowedConnection } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import type { FlagPushEvent } from "../events.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";

/** Trying again would only hold up the account's other work in this queue. */
const isAnswer = (error: unknown): boolean =>
	error instanceof FlagRefusedError ||
	error instanceof MailLeftFolderError ||
	error instanceof MailboxCursorPausedError ||
	isNotFoundError(error);

/**
 * Sends one read, star or spam mark to the mail server. The change is made once
 * the server shows it. When the server doesn't take it, or the last try fails, the
 * mail goes back to how the server has it.
 */
export const handleFlagPush = async (
	{ accountId, messageId, flagName }: FlagPushEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const {
		account: accounts,
		mailbox,
		message,
		flagPush,
		flagQueue,
	} = ctx.client;

	const change = await flagPush.find(messageId, flagName);
	if (!change) return;
	const account = await accounts.get(accountId);
	if (isAccountDeleted(account, log)) return;

	const send = async (scope: BorrowedConnection): Promise<void> => {
		// The row is read after the wait for the connection, because Remit's own
		// move of this mail can have had it.
		const connection = await scope.getConnection();
		const mail = await message.get(messageId);
		const folder = await mailbox.get(
			accountId,
			uidMailboxIdOf(mail) ?? mail.mailboxId,
		);
		const guarded = guardConnectionCursor(
			connection,
			{ mailboxService: mailbox },
			accountId,
			folder,
		);
		await guarded.openBox(folder.fullPath, false);
		await guarded.changeFlag(mail.uid, flagName, change.operation);
		await flagQueue.settle(change);
	};

	const isSent = await withOAuthLifecycle(
		buildLifecycleDeps(ctx.client.secrets, accounts, ctx.oauth),
		account,
		log,
		(credentials) => {
			const scope = pool.borrow(account, credentials);
			return send(scope).finally(() => scope.release());
		},
	).catch((error: unknown) => {
		if (!isAnswer(error)) {
			if (
				error instanceof RefusedForNowError ||
				receiveCount < config.attempts.flagPush
			) {
				throw error;
			}
			metrics.imapFailure("FLAG_PUSH_EXHAUSTED", "other", 1);
		}
		log.warn(
			{ messageId, flagName, accountId, operation: change.operation, error },
			"The mail server did not take the change, so it is put back",
		);
		return false;
	});
	if (isSent) return;
	if (await flagQueue.putBack(change)) {
		await tellChangeUndone(ctx.client, account);
	}
};
