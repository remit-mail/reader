import { AccountService } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import type {
	ListedProvider,
	ProviderList,
	SignInClient,
} from "@remit/mail-oauth-service";
import { type GoogleOptions, googleProvider } from "@remit/provider-google";
import { microsoftProvider } from "@remit/provider-microsoft";
import { optional, required } from "./env-keys.js";
import {
	type MsOAuthCredentials,
	msOAuthCredentialsFromSecret,
} from "./msoauth-secrets-manager.js";

const microsoftCredentials = (
	env: NodeJS.ProcessEnv,
): (() => Promise<MsOAuthCredentials>) | undefined => {
	const clientId = optional(env, "MSOAUTH_CLIENT_ID");
	const clientSecret = optional(env, "MSOAUTH_CLIENT_SECRET");
	if (clientId && clientSecret) {
		return async () => ({ clientId, clientSecret });
	}
	const secretArn = optional(env, "MSOAUTH_SECRET_ARN");
	return secretArn ? msOAuthCredentialsFromSecret(secretArn) : undefined;
};

/**
 * The client of one provider for a host's list. One that can't be read takes
 * away the sign-in of its own provider, and leaves the others in the list.
 */
export const readableClient = (
	provider: string,
	read: () => Promise<SignInClient>,
): Promise<SignInClient | undefined> =>
	read().catch((error: unknown) => {
		logger.error(
			{ alert: "sign_in_client_unreadable", provider, error },
			"The client of a sign-in provider can't be read, so nobody can sign in with it",
		);
		return undefined;
	});

const microsoftFromEnv = (
	env: NodeJS.ProcessEnv,
): (() => Promise<ListedProvider>) => {
	const tokenEndpoint = optional(env, "MSOAUTH_TOKEN_ENDPOINT");
	const overrides = tokenEndpoint ? { tokenEndpoint } : {};
	const credentials = microsoftCredentials(env);
	if (!credentials) return async () => microsoftProvider({ overrides });

	const redirectUri = required(
		env,
		"MSOAUTH_REDIRECT_URI",
		"It is derived from PUBLIC_ORIGIN — set PUBLIC_ORIGIN in the deploy env file (deploy/vps/.env) and restart, or set MSOAUTH_REDIRECT_URI directly.",
	);
	return async () =>
		microsoftProvider({
			client: await readableClient("microsoft", async () => ({
				...(await credentials()),
				redirectUri,
				services: Object.values(AccountService),
			})),
			overrides,
		});
};

/**
 * The stand-in for Google that tests run against (`@remit/fake-google`). It
 * brings a client of its own, so no client that somebody made at Google ever
 * goes to this address. A server that has one can't start with this setting.
 */
const googleStandIn = (env: NodeJS.ProcessEnv): GoogleOptions => {
	const origin = optional(env, "GOOGLE_STAND_IN_ORIGIN");
	if (!origin) return {};
	if (
		optional(env, "GOOGLE_OAUTH_CLIENT_ID") ||
		optional(env, "GOOGLE_OAUTH_CLIENT_SECRET")
	) {
		throw new Error(
			"GOOGLE_STAND_IN_ORIGIN is only for tests, and this server has a client at Google. Remove GOOGLE_STAND_IN_ORIGIN from the deploy env file and restart.",
		);
	}
	return {
		client: {
			clientId: "fake-google-client",
			clientSecret: "fake-google-secret",
			redirectUri: required(
				env,
				"GOOGLE_OAUTH_REDIRECT_URI",
				"The stand-in sends people back to it.",
			),
			services: [AccountService.Calendar],
		},
		overrides: {
			authorizationEndpoint: `${origin}/o/oauth2/v2/auth`,
			tokenEndpoint: `${origin}/token`,
			calendarApi: `${origin}/calendar/v3`,
		},
	};
};

/** The provider list of a host that keeps its config in the environment. */
export const providersFromEnv = (env: NodeJS.ProcessEnv): ProviderList => {
	const microsoft = microsoftFromEnv(env);
	// Google has no client here yet. It is listed for what it says about Gmail,
	// which also holds for an account with an app password.
	const google = googleProvider(googleStandIn(env));
	return async () => [await microsoft(), google];
};
