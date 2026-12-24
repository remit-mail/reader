import type { AccountItem } from "@remit/data-ports";
import {
	composeSettingName,
	parseAccountSettingValue,
} from "@remit/data-ports/account-settings";
import { signInProviderOf } from "@remit/data-ports/account-sign-in";
import type { ClassificationSettingRow } from "@remit/data-ports/classification-resolver";
import { AccountSettingName, OutsideClassification } from "@remit/domain-enums";
import type { AccountProvider } from "@remit/mail-oauth-service";

export type OutsideClassificationValue =
	(typeof OutsideClassification)[keyof typeof OutsideClassification];

export const outsideClassificationName = (accountId: string): string =>
	composeSettingName(AccountSettingName.OutsideClassification, accountId);

/**
 * Whether mail of this account may go to the classification service at
 * `baseUrl`. `provider` is the one the account has its sign-in with. Nobody is
 * asked about mail that comes in with an app password, also when a calendar has
 * a sign-in on the same account.
 */
export const outsideClassificationOf = (
	account: Pick<AccountItem, "accountId" | "authType" | "provider">,
	provider: Pick<AccountProvider, "outsideClassificationNeedsConsent">,
	settings: readonly ClassificationSettingRow[],
	baseUrl: string | undefined,
): OutsideClassificationValue => {
	if (
		!signInProviderOf(account) ||
		!provider.outsideClassificationNeedsConsent
	) {
		return OutsideClassification.NotNeeded;
	}
	const name = outsideClassificationName(account.accountId);
	const row = settings.find((setting) => setting.name === name);
	if (!row) return OutsideClassification.NotAsked;
	const given = parseAccountSettingValue(
		AccountSettingName.OutsideClassification,
		row.value,
	).value;
	return given.baseUrl === baseUrl
		? given.answer
		: OutsideClassification.NotAsked;
};
