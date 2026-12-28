import type { RemitClient } from "@remit/backend/client";
import type { AccountItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { endLostChanges, LOST_AFTER_MILLIS } from "@remit/mailbox-service";
import { tellChangeUndone } from "./change-undone.js";

/**
 * The scheduler's check of an account. Mail can also wait in a folder that the server
 * no longer has. Resolves with the number of mails that were not moved or erased.
 */
export const endLostChangesOf = async (
	client: Pick<RemitClient, "accountSetting" | "mailbox" | "message">,
	account: AccountItem,
	now: number,
): Promise<number> => {
	const { mailbox, message } = client;
	const { accountId } = account;
	const folders = [
		...(await mailbox.listAllByAccount(accountId)),
		...(await mailbox.findBySyncStatus(accountId, MailboxSyncStatus.gone)),
	];
	const count = await endLostChanges(
		message,
		folders.map(({ mailboxId }) => mailboxId),
		now - LOST_AFTER_MILLIS,
	);
	if (count > 0) await tellChangeUndone(client, account);
	return count;
};
