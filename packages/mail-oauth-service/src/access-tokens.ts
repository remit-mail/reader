import type { AccessToken, AccountServiceName } from "./provider.js";
import { type ProviderList, providerByKey } from "./provider-list.js";

export interface AccessTokenRequest {
	accountId: string;
	/** The provider's key. */
	provider: string;
	service: AccountServiceName;
	refreshToken: string;
	/** An access token that the provider refused. It isn't handed out again. */
	refused?: string;
}

export interface AccessTokenService {
	/**
	 * A valid access token for one service of an account. Callers at the same
	 * moment share one refresh. Throws `RefreshTokenError`.
	 *
	 * What it keeps belongs to one sign-in. After a new one it asks again, so a
	 * token or a refusal of the sign-in before doesn't reach that.
	 *
	 * When the provider replaced the refresh token, the answer holds the new one
	 * and the caller stores it.
	 */
	getAccessToken(request: AccessTokenRequest): Promise<AccessToken>;
}

/** Tokens are refreshed 5 minutes before expiry. */
const EXPIRY_BUFFER_SECS = 5 * 60;

const isExpiringSoon = (token: AccessToken): boolean =>
	token.expiresAt - Math.floor(Date.now() / 1000) < EXPIRY_BUFFER_SECS;

interface KeptToken {
	token: AccessToken;
	/** The one it came from, and the one that took its place at that moment. */
	refreshTokens: readonly string[];
}

/** The tokens every mail job shares. It keeps them for as long as it lives. */
export const createAccessTokenService = (
	providers: ProviderList,
): AccessTokenService => {
	const tokens = new Map<string, KeptToken>();
	const refreshes = new Map<string, Promise<AccessToken>>();

	const refresh = async (
		key: string,
		request: AccessTokenRequest,
	): Promise<AccessToken> => {
		const { provider } = await providerByKey(providers, request.provider);
		const token = await provider.signIn.refresh(
			request.refreshToken,
			request.service,
		);
		tokens.set(key, {
			// Without the new refresh token, because one caller stores it.
			token: { ...token, refreshToken: undefined },
			refreshTokens: [
				request.refreshToken,
				...(token.refreshToken ? [token.refreshToken] : []),
			],
		});
		return token;
	};

	return {
		getAccessToken: async (request) => {
			const key = `${request.accountId} ${request.service}`;
			const kept = tokens.get(key);
			if (
				kept?.refreshTokens.includes(request.refreshToken) &&
				kept.token.accessToken !== request.refused &&
				!isExpiringSoon(kept.token)
			) {
				return kept.token;
			}

			const ofSignIn = `${key} ${request.refreshToken}`;
			const running = refreshes.get(ofSignIn);
			if (running) return running;
			const started = refresh(key, request).finally(() =>
				refreshes.delete(ofSignIn),
			);
			refreshes.set(ofSignIn, started);
			return started;
		},
	};
};
