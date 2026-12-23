import { type MessageLinker, messageLinker } from "@remit/backend/message-link";
import type { MailSources } from "@remit/backend/unified-threads";
import type {
	AccountItem,
	LabelItem,
	MailboxSummary,
	ThreadMessageItem,
} from "@remit/data-ports";
import { AccountService } from "@remit/domain-enums";
import type { McpDeps } from "./deps.js";

/** What an answer about mail needs besides the mail, read once per call. */
export interface MailContext {
	accounts: AccountItem[];
	labels: LabelItem[];
	mailboxes: MailboxSummary[];
	/** What the app's own list is made of. */
	sources: MailSources;
	/** The account and folder a mail is in, by name, and the link that opens it. */
	placeOf: (
		row: Pick<ThreadMessageItem, "messageId" | "threadId" | "mailboxId">,
	) => { account?: string; folder?: string; link: string };
}

export const readMailContext = async (
	deps: McpDeps,
	accountConfigId: string,
): Promise<MailContext> => {
	const { client, apiConfig } = deps;
	const [accounts, settings, labels] = await Promise.all([
		client.account.listAllByAccountConfig(accountConfigId),
		client.accountSetting.listByAccountConfig(accountConfigId),
		client.label.listByAccountConfig(accountConfigId),
	]);
	const accountIds = accounts.map(({ accountId }) => accountId);
	const [mailboxes, linkTo]: [MailboxSummary[], MessageLinker] =
		await Promise.all([
			client.mailbox.listSummariesByAccounts(accountIds),
			messageLinker(client, apiConfig.publicOrigin, accountIds, settings),
		]);
	const mailboxById = new Map(
		mailboxes.map((mailbox) => [mailbox.mailboxId, mailbox]),
	);
	const emailByAccountId = new Map(
		accounts.map(({ accountId, email }) => [accountId, email]),
	);
	return {
		accounts,
		labels,
		mailboxes,
		sources: {
			accounts: accounts.filter(({ syncedServices }) =>
				syncedServices.includes(AccountService.Mail),
			),
			settings,
			mailboxes,
		},
		placeOf: (row) => {
			const mailbox = mailboxById.get(row.mailboxId);
			return {
				account: mailbox && emailByAccountId.get(mailbox.accountId),
				folder: mailbox?.fullPath,
				link: linkTo(row),
			};
		},
	};
};
