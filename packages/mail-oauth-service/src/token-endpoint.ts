import { type RefreshError, RefreshTokenError } from "./types.js";

const TIMEOUT_MS = 30_000;

/** Holds more than this, and what that is differs by provider. */
export interface TokenErrorResponse {
	error: string;
}

interface TokenResponse extends Partial<TokenErrorResponse> {
	access_token: string;
	expires_in: number;
	refresh_token?: string;
	id_token?: string;
	scope?: string;
}

export interface IssuedToken {
	accessToken: string;
	/** Epoch seconds */
	expiresAt: number;
	refreshToken?: string;
	/** Says who signed in, when `openid` was asked for. */
	idToken?: string;
	/** As the provider wrote it, separated by spaces. */
	scope?: string;
}

/** Reads a refusal with the provider's own rules. */
export type ClassifyTokenError = (
	httpStatus: number,
	body: TokenErrorResponse,
) => RefreshError;

const transient = (code: string): RefreshTokenError =>
	new RefreshTokenError({ kind: "transient", code });

/** One call to a provider's token endpoint. Throws `RefreshTokenError`. */
export const requestToken = async (
	endpoint: string,
	params: Record<string, string>,
	classifyError: ClassifyTokenError,
): Promise<IssuedToken> => {
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(params).toString(),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	}).catch(() => {
		throw transient("network_error");
	});
	const body = await response.json().then(
		(json) => json as TokenResponse,
		() => {
			throw transient("invalid_response");
		},
	);
	if (body.error) {
		throw new RefreshTokenError(
			classifyError(response.status, { ...body, error: body.error }),
		);
	}
	if (!response.ok) throw transient(`http_${response.status}`);

	return {
		accessToken: body.access_token,
		expiresAt: Math.floor(Date.now() / 1000) + body.expires_in,
		scope: body.scope,
		...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
		...(body.id_token ? { idToken: body.id_token } : {}),
	};
};
