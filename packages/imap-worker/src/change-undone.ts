import type { RemitClient } from "@remit/backend/client";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

/**
 * Tells the app, through the sync status, that a change was undone and that it
 * has to read again. It comes after what the app is to read.
 */
export const tellChangeUndone = async (
	{ accountSetting }: Pick<RemitClient, "accountSetting">,
	{
		accountId,
		accountConfigId,
	}: { accountId: string; accountConfigId: string },
): Promise<void> => {
	await accountSetting.upsert({
		accountConfigId,
		name: composeSettingName(AccountSettingName.LastChangeUndoneAt, accountId),
		value: { kind: "Number", value: Date.now() },
	});
};
