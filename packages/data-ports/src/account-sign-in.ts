import { AccountAuthType } from "@remit/domain-enums";
import type { AccountItem } from "./types.js";

type SignInFields = Pick<AccountItem, "authType" | "provider">;

/**
 * A Microsoft account has two forms: `oauthMicrosoft` without a provider, and
 * `oauth` with this one. This file is the only place that knows it.
 */
const MICROSOFT = "microsoft";

/** The key of the provider that the mail of an account signs in with, if any. */
export const signInProviderOf = ({
	authType,
	provider,
}: Partial<SignInFields>): string | undefined => {
	if (authType === AccountAuthType.OauthMicrosoft) return MICROSOFT;
	return authType === AccountAuthType.Oauth ? provider : undefined;
};

/**
 * The key of the provider an account has a sign-in with, for its mail or only
 * for its calendar. It stays when the provider ended that sign-in.
 */
export const linkedProviderOf = (
	account: Partial<SignInFields>,
): string | undefined =>
	signInProviderOf(account) ?? (account.provider || undefined);

/**
 * What the API and a config file call the sign-in of an account. Both know a
 * Microsoft account by its old form alone.
 */
export const shownAuthType = (
	account: Partial<SignInFields>,
): AccountItem["authType"] =>
	signInProviderOf(account) === MICROSOFT
		? AccountAuthType.OauthMicrosoft
		: (account.authType ?? AccountAuthType.Password);

/**
 * What the row of a new account stores for its provider. Microsoft keeps the old
 * form, because a version from before the new one can't read that.
 */
export const signInFieldsFor = (provider: string): SignInFields =>
	provider === MICROSOFT
		? { authType: AccountAuthType.OauthMicrosoft, provider: "" }
		: { authType: AccountAuthType.Oauth, provider };
