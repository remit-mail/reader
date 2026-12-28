import type {
	AccountItem,
	IMailboxRepository,
	MailboxLease,
} from "@remit/data-ports";
import { AccountService } from "@remit/domain-enums";
import { isMailboxReachable, letGoOfMail } from "@remit/mailbox-service";
import type { BorrowedConnection } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import { emitMailboxResync } from "./emit-resync.js";

/**
 * The folders of an account with its mail off that still give up their mail.
 *
 * Switching mail off puts the folders back to never read, and that is what asks for
 * this. A mailbox that can't be reached keeps its copy, because it can be the only one.
 */
export const foldersToEmpty = async (
	mailbox: Pick<IMailboxRepository, "listNeverReadWithMail">,
	account: AccountItem,
): Promise<string[]> =>
	isMailboxReachable(account)
		? mailbox.listNeverReadWithMail(account.accountId)
		: [];

/**
 * Throws unless the mail server answers for this mailbox now. The pool can hand out a
 * connection that signed in long ago, so signing in alone doesn't say that.
 */
export const hearFromServer = async (
	borrowed: BorrowedConnection,
): Promise<void> => {
	const connection = await borrowed.getConnection();
	const { outcome } = await connection.readMailboxStatus("INBOX");
	if (outcome === "Refused") {
		throw new Error("The mail server refused to open the inbox");
	}
};

/**
 * Lets go of Remit's copy of the mail in a folder, once the mail of its account is
 * off. The mail server only has to answer first, and keeps everything. Mail with a
 * change that waits stays, and the scheduler asks for this folder again.
 */
export const letGoOfFolder = async (
	ctx: ProcessContext,
	account: AccountItem,
	mailboxId: string,
	borrowed: BorrowedConnection,
	lease: MailboxLease,
): Promise<void> => {
	const startedAt = Date.now();
	const { account: accountService, mailbox, message } = ctx.client;
	const { accountId } = account;
	// Asked under the lock, because a round can have read the folder just before.
	if (!(await foldersToEmpty(mailbox, account)).includes(mailboxId)) return;
	await hearFromServer(borrowed).finally(() => borrowed.release());

	const { letGo, hasMore } = await letGoOfMail(
		message,
		lease,
		mailboxId,
		startedAt,
	);
	ctx.log.info(
		{ accountId, mailboxId, letGo, hasMore },
		"Let go of the copy of a folder, because mail is off",
	);
	// A round that was asked for meanwhile found the folder locked.
	const { syncedServices } = await accountService.get(accountId);
	if (hasMore || syncedServices.includes(AccountService.Mail)) {
		await emitMailboxResync(emitFrom(ctx), { accountId, mailboxId });
	}
};
