import type { AccountServiceName } from "./provider.js";

/** How a sign-in ended, for the app that the browser goes back to. */
export type SignInOutcome =
	/** `missing` is what the person picked and didn't give. */
	| {
			kind: "Connected";
			accountId: string;
			missing: readonly AccountServiceName[];
	  }
	/** The provider's own code, or the one of remit when remit refused. */
	| { kind: "Refused"; code: string }
	| {
			kind: "ServicesMissing";
			email: string;
			services: readonly AccountServiceName[];
	  }
	/** `accountId` is the account that was meant, `email` the mailbox that came back. */
	| { kind: "OtherMailbox"; accountId: string; email: string };

const queryOf = (outcome: SignInOutcome): Record<string, string> => {
	switch (outcome.kind) {
		case "Connected":
			return {
				connected: outcome.accountId,
				...(outcome.missing.length > 0 && {
					missingServices: outcome.missing.join(","),
				}),
			};
		case "Refused":
			return { oauthError: outcome.code };
		case "ServicesMissing":
			return {
				oauthError: "scope_not_granted",
				oauthEmail: outcome.email,
				missingServices: outcome.services.join(","),
			};
		case "OtherMailbox":
			return {
				oauthError: "other_mailbox",
				oauthEmail: outcome.email,
				accountId: outcome.accountId,
			};
	}
};

/** Where the browser goes after a provider's page. The app words it by the provider's key. */
export const signInReturnUrl = (
	accountSettingsUrl: string,
	provider: string,
	outcome: SignInOutcome,
): string => {
	const url = new URL(accountSettingsUrl);
	url.search = new URLSearchParams({
		provider,
		...queryOf(outcome),
	}).toString();
	return url.href;
};
