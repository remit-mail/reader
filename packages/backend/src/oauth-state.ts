import type { AccountService as AccountServiceName } from "@remit/api-openapi-types";
import { AccountService } from "@remit/domain-enums";
import { readSignedText, signText } from "./signed-text.js";

const LABEL = "oauth-state-signing";

export interface OAuthState {
	accountConfigId: string;
	nonce: string;
	/** In milliseconds. */
	expiresAt: number;
	provider: string;
	/** The account the sign-in is for, when the person started from one. */
	accountId?: string;
	/** What the sign-in asked the provider for. */
	services: AccountServiceName[];
	/**
	 * The part of `services` that the person picked. The rest is what the account
	 * of the given address already had on, and another account doesn't get it.
	 */
	picked: AccountServiceName[];
	/** From which day on the account reads its mail, when the person chose it at the start. */
	syncFrom?: string;
}

const ACCOUNT_SERVICES: readonly string[] = Object.values(AccountService);

const isServiceList = (value: unknown): value is AccountServiceName[] =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.every(
		(service) =>
			typeof service === "string" && ACCOUNT_SERVICES.includes(service),
	);

export async function signState(
	payload: OAuthState,
	clientSecret: string,
): Promise<string> {
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return signText(LABEL, encoded, clientSecret);
}

export async function verifyState(
	state: string,
	clientSecret: string,
): Promise<OAuthState> {
	const encoded = readSignedText(LABEL, state, clientSecret);
	if (encoded === null) throw new Error("State signature verification failed");

	const payload = JSON.parse(
		Buffer.from(encoded, "base64url").toString("utf8"),
	) as OAuthState;

	if (!isServiceList(payload.services)) {
		throw new Error("State names no requested services");
	}

	return payload;
}

/** The web client's account settings, where every sign-in with a provider lands. */
export const ACCOUNT_SETTINGS_ROUTE = "/settings/accounts";
