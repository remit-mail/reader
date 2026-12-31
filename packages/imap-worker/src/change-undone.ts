import type { RemitClient } from "@remit/backend/client";
import type { AccountAsRead } from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

type Settings = Pick<RemitClient, "accountSetting">;
type Account = AccountAsRead & { accountConfigId: string };

const stamp = async (
	{ accountSetting }: Settings,
	account: Account,
	name: "LastChangeUndoneAt" | "LastChangeRefusedAt",
): Promise<void> => {
	await accountSetting.upsertOfAccount(account, {
		accountConfigId: account.accountConfigId,
		name: composeSettingName(AccountSettingName[name], account.accountId),
		value: { kind: "Number", value: Date.now() },
	});
};

/**
 * Tells the app, through the sync status, that it has to read again, because mail is no
 * longer where it was. It comes after what the app is to read.
 */
export const tellMailLeft = (
	client: Settings,
	account: Account,
): Promise<void> => stamp(client, account, "LastChangeUndoneAt");

/** Tells the app the same after a change that was not made, and ends a running organize job. */
export const tellChangeUndone = async (
	client: Settings,
	account: Account,
): Promise<void> => {
	await stamp(client, account, "LastChangeRefusedAt");
	await tellMailLeft(client, account);
};
