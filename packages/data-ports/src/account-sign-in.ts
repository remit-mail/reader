import { AccountAuthType } from "@remit/domain-enums";
import type { AccountItem } from "./types.js";

/** The key of the provider that the mail of an account signs in with, if any. */
export const signInProviderOf = ({
	authType,
	provider,
}: Partial<Pick<AccountItem, "authType" | "provider">>): string | undefined =>
	authType === AccountAuthType.Oauth ? provider : undefined;

/**
 * The key of the provider an account has a sign-in with, for its mail or only
 * for its calendar. It stays when the provider ended that sign-in.
 */
export const linkedProviderOf = ({
	provider,
}: Partial<Pick<AccountItem, "provider">>): string | undefined =>
	provider || undefined;
