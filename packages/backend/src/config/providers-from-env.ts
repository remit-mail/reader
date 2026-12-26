import { AccountService } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import type {
	AccountServiceName,
	ListedProvider,
	ProviderList,
	SignInClient,
} from "@remit/mail-oauth-service";
import { googleProvider } from "@remit/provider-google";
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

const isService = (name: string): name is AccountServiceName =>
	Object.values<string>(AccountService).includes(name);

const googleServices = (env: NodeJS.ProcessEnv): AccountServiceName[] => {
	const names = (optional(env, "GOOGLE_OAUTH_SERVICES") ?? "Calendar")
		.split(",")
		.map((name) => name.trim());
	// Without the value: the secret can be on this line by mistake, and this
	// goes in the log.
	if (!names.every(isService))
		throw new Error(
			"GOOGLE_OAUTH_SERVICES has to be Calendar or Calendar,Mail",
		);
	return names;
};

/**
 * Google is listed without a client too, for what it says about Gmail. That also
 * holds for an account with an app password.
 */
const googleFromEnv = (
	env: NodeJS.ProcessEnv,
): (() => Promise<ListedProvider>) => {
	const clientId = optional(env, "GOOGLE_OAUTH_CLIENT_ID");
	const clientSecret = optional(env, "GOOGLE_OAUTH_CLIENT_SECRET");
	if (!clientId || !clientSecret) return async () => googleProvider({});

	const redirectUri = required(
		env,
		"GOOGLE_OAUTH_REDIRECT_URI",
		"It is derived from PUBLIC_ORIGIN — set PUBLIC_ORIGIN in the deploy env file (deploy/vps/.env) and restart, or set GOOGLE_OAUTH_REDIRECT_URI directly.",
	);
	const client = readableClient("google", async () => ({
		clientId,
		clientSecret,
		redirectUri,
		services: googleServices(env),
	}));
	return async () => googleProvider({ client: await client });
};

/** The provider list of a host that keeps its config in the environment. */
export const providersFromEnv = (env: NodeJS.ProcessEnv): ProviderList => {
	const microsoft = microsoftFromEnv(env);
	const google = googleFromEnv(env);
	return async () => [await microsoft(), await google()];
};
