import type { AccessToken, AccountServiceName } from "./provider.js";
import { type ProviderList, providerByKey } from "./provider-list.js";

export interface AccessTokenRequest {
	accountId: string;
	/** The provider's key. */
	provider: string;
	service: AccountServiceName;
	refreshToken: string;
	/** When the person signed in. It stays when the provider replaces the refresh token. */
	signedInAt: number | undefined;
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
		// a newer one.
		tokens.set(key, { ...token, refreshToken: undefined });
		return token;
	};

	return {
		getAccessToken: async (request) => {
			const { accountId, service, signedInAt, refreshToken, refused } = request;
			const key = `${accountId} ${service} ${signedInAt}`;
			const token = tokens.get(key);
			if (token && token.accessToken !== refused && !isExpiringSoon(token)) {
				return token;
			}

			// A refusal is about one refresh token, and not about the one after it.
			const refreshKey = `${key} ${refreshToken}`;
			const running = refreshes.get(refreshKey);
			if (running) return running;
			const started = refresh(key, request).finally(() =>
				refreshes.delete(refreshKey),
			);
			refreshes.set(refreshKey, started);
			return started;
		},
	};
};
