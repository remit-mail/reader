import type { Logger } from "@remit/logger";
import type { AccessToken, AccountServiceName } from "./provider.js";
import { type ProviderList, providerByKey } from "./provider-list.js";
import { RefreshTokenError } from "./types.js";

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
	/** Asks the provider, also when a token is kept: something will rest on it. */
	fresh?: boolean;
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

/** Only the operator can solve this, so every sign-in stays and the log tells them. */
const alertOperator = (
	error: unknown,
	{ accountId, provider }: AccessTokenRequest,
	log: Logger,
): void => {
	if (!(error instanceof RefreshTokenError) || error.error.kind !== "config") {
		return;
	}
	log.error(
		{
			alert: "sign_in_client_refused",
			accountId,
			provider,
			errorCode: error.error.code,
		},
		"The sign-in client of this instance is missing or refused; the sign-in stays",
	);
};

/** The tokens every mail job shares. It keeps them for as long as it lives. */
export const createAccessTokenService = (
	providers: ProviderList,
	log: Logger,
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
			const { accountId, service, signedInAt, refreshToken, refused, fresh } =
				request;
			const key = `${accountId} ${service} ${signedInAt}`;
			const token = tokens.get(key);
			if (
				token &&
				!fresh &&
				token.accessToken !== refused &&
				!isExpiringSoon(token)
			) {
				return token;
			}

			// A refusal is about one refresh token, and not about the one after it.
			const refreshKey = `${key} ${refreshToken}`;
			const running = refreshes.get(refreshKey);
			if (running) return running;
			const started = refresh(key, request)
				.catch((error: unknown) => {
					alertOperator(error, request, log);
					throw error;
				})
				.finally(() => refreshes.delete(refreshKey));
			refreshes.set(refreshKey, started);
			return started;
		},
	};
};
