import type {
	AccessToken,
	AccountProvider,
	AccountServiceName,
	SignInGrant,
} from "./provider.js";
import { RefreshTokenError } from "./types.js";

/**
 * Asks for `services` on top of what a sign-in already gave, one token each. A
 * service that the person's consent lacks stays out of `grantedScopes`.
 */
export const redeemServices = async (
	refresh: AccountProvider["signIn"]["refresh"],
	grant: SignInGrant,
	services: readonly AccountServiceName[],
): Promise<SignInGrant> => {
	if (!grant.refreshToken) return grant;
	let refreshToken: string = grant.refreshToken;
	const grantedScopes = new Set(grant.grantedScopes);
	for (const service of services) {
		const token: AccessToken | null = await refresh(
			refreshToken,
			service,
		).catch((error: unknown) => {
			if (
				!(error instanceof RefreshTokenError) ||
				error.error.kind !== "reauth-required"
			)
				throw error;
			return null;
		});
		if (!token) continue;
		for (const scope of token.grantedScopes) grantedScopes.add(scope);
		refreshToken = token.refreshToken ?? refreshToken;
	}
	return { ...grant, refreshToken, grantedScopes: [...grantedScopes] };
};
