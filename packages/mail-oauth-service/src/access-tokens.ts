import type { AccessToken, AccountServiceName } from "./provider.js";
import { type ProviderList, providerByKey } from "./provider-list.js";

export interface AccessTokenRequest {
	accountId: string;
	/** The provider's key. */
	provider: string;
	service: AccountServiceName;
	refreshToken: string;
}

export interface AccessTokenService {
	/**
	 * A valid access token for one service of an account. Callers at the same
	 * moment share one refresh. Throws `RefreshTokenError`.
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

/** The tokens every mail job shares. It keeps them for as long as it lives. */
export const createAccessTokenService = (
	providers: ProviderList,
): AccessTokenService => {
	const tokens = new Map<string, AccessToken>();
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
		// Without the new refresh token: handed out again, it would be stored over
		// the one of a later sign-in.
		tokens.set(key, { ...token, refreshToken: undefined });
		return token;
	};

	return {
		getAccessToken: async (request) => {
			const key = `${request.accountId} ${request.service}`;
			const token = tokens.get(key);
			if (token && !isExpiringSoon(token)) return token;

			const running = refreshes.get(key);
			if (running) return running;
			const started = refresh(key, request).finally(() =>
				refreshes.delete(key),
			);
			refreshes.set(key, started);
			return started;
		},
	};
};
