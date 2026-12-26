import type { RemitClient } from "@remit/backend/client";
import type { AccountAsRead } from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

/**
 * Tells the app, through the sync status, that a change was undone and that it
 * has to read again. It comes after what the app is to read.
 */
export const tellChangeUndone = async (
	{ accountSetting }: Pick<RemitClient, "accountSetting">,
	account: AccountAsRead & { accountConfigId: string },
): Promise<void> => {
	await accountSetting.upsertOfAccount(account, {
		accountConfigId: account.accountConfigId,
		name: composeSettingName(
			AccountSettingName.LastChangeUndoneAt,
			account.accountId,
		),
		value: { kind: "Number", value: Date.now() },
	});
};
