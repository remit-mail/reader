import type {
	AccountDataPurgeEvent,
	AccountItem,
	IAccountRepository,
	QueueProducer,
} from "@remit/data-ports";
import type { Logger } from "@remit/logger";

export interface AccountDeletionDeps {
	account: Pick<IAccountRepository, "markRemoved">;
	queue: QueueProducer<AccountDataPurgeEvent>;
	log: Logger;
}

export const deleteAccount = async (
	deps: AccountDeletionDeps,
	account: Pick<AccountItem, "accountId" | "accountConfigId">,
	deletedAt: number,
	changeIds: readonly string[] = [],
): Promise<void> => {
	const { accountId, accountConfigId } = account;
	// Purge first: an account whose request never left still reads as not deleted, so a person can remove it again.
	await deps.queue.send({
		body: { type: "AccountDataPurge", accountId, accountConfigId },
	});
	await deps.account.markRemoved(accountId, deletedAt, changeIds);
	deps.log.info({ accountId, accountConfigId }, "Account data purge initiated");
};
