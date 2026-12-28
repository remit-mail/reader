import type { RemitClient } from "@remit/backend/client";
import type { AccountItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { type ChangeMailDeps, endLostChanges } from "@remit/mailbox-service";
import { tellChangeUndone } from "./change-undone.js";

/** How long a move or erase is left to its job. */
export const LOST_AFTER_MILLIS = 60 * 60 * 1000;

export interface LostChangesDeps {
	client: Pick<RemitClient, "accountSetting" | "mailbox" | "message">;
	queue: ChangeMailDeps["queue"];
}

/** Resolves with the number of mails that are listed again as not deleted. */
export const endLostChangesIn = async (
	{ client, queue }: LostChangesDeps,
	account: AccountItem,
	mailboxIds: readonly string[],
	since: number,
): Promise<number> => {
	const notErased = await endLostChanges(
		{ message: client.message, mailbox: client.mailbox, queue },
		account.accountId,
		mailboxIds,
		since,
	);
	if (notErased > 0) await tellChangeUndone(client, account);
	return notErased;
};

/**
 * The scheduler's check of an account. Mail can also wait in a folder that the server
 * no longer has.
 */
export const endLostChangesOf = async (
	deps: LostChangesDeps,
	account: AccountItem,
	now: number,
): Promise<number> => {
	const { mailbox } = deps.client;
	const { accountId } = account;
	const folders = [
		...(await mailbox.listAllByAccount(accountId)),
		...(await mailbox.findBySyncStatus(accountId, MailboxSyncStatus.gone)),
	];
	return endLostChangesIn(
		deps,
		account,
		folders.map(({ mailboxId }) => mailboxId),
		now - LOST_AFTER_MILLIS,
	);
};
