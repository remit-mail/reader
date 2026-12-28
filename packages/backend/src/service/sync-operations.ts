import {
	composeSettingName,
	parseAccountSettingValue,
} from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";
import { ownedAccount } from "@remit/mailbox-service";
import { toMailboxSyncProgress } from "../handlers/sync-progress.js";
import type { RemitClient } from "./data-client.js";
import { unwrap } from "./refusal.js";
import { triggerAccountSync } from "./trigger-sync.js";

export const triggerSyncFor = async (
	client: RemitClient<"sync">,
	accountConfigId: string,
	accountId: string,
) => {
	const account = await client.account.get(accountId);
	unwrap(ownedAccount(account, accountConfigId, "act"));
	const { requestedAt } = await triggerAccountSync({
		queue: client.queues.sync,
		accountId: account.accountId,
		explicitRequest: true,
	});
	return {
		triggered: true,
		message: `Sync triggered for account ${accountId}`,
		requestedAt,
	};
};

/** When a change to the mail of an account was last put back, in epoch milliseconds. */
export const changeUndoneAt = async (
	client: Pick<RemitClient, "accountSetting">,
	accountConfigId: string,
	accountId: string,
): Promise<number | undefined> => {
	const undone = await client.accountSetting.get(
		accountConfigId,
		composeSettingName(AccountSettingName.LastChangeUndoneAt, accountId),
	);
	return undone === null
		? undefined
		: parseAccountSettingValue(
				AccountSettingName.LastChangeUndoneAt,
				undone.value,
			).value;
};

export const getSyncStatusFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
) => {
	const account = await client.account.get(accountId);
	unwrap(ownedAccount(account, accountConfigId, "read"));
	const [mailboxes, lastChangeUndoneAt] = await Promise.all([
		client.mailbox.listAllByAccount(accountId),
		changeUndoneAt(client, accountConfigId, accountId),
	]);
	return {
		accountId: account.accountId,
		syncPhase: account.syncPhase,
		mailboxCountTotal: account.mailboxCountTotal,
		mailboxCountSynced: account.mailboxCountSynced,
		lastSyncAt: account.lastSyncAt,
		syncRequestedAt: account.syncRequestedAt,
		lastChangeUndoneAt,
		mailboxes: mailboxes.map(toMailboxSyncProgress),
	};
};
