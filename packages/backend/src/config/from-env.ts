import { getHeapStatistics } from "node:v8";
import {
	resolveSelfSignUpEnabled,
	resolveSignInEnabled,
} from "@remit/auth-service/verifier";
import { logger } from "@remit/logger";
import { providersFromSettings } from "@remit/mail-oauth-service";
import { publicFetch } from "../public-fetch.js";
import type { ApiConfig, AuthConfig, Switch } from "./api-config.js";
import { optional, required } from "./env-keys.js";
import { providerPlugins } from "./provider-plugins.js";

const DEFAULT_UPDATE_CONTROL_DIR = "/data/control";

const commaList = (raw: string | undefined): readonly string[] =>
	(raw ?? "")
		.split(",")
		.map((origin) => origin.trim())
		.filter((origin) => origin.length > 0);

const switchOf = (on: boolean): Switch => (on ? "Enabled" : "Disabled");

const authFromEnv = (env: NodeJS.ProcessEnv): AuthConfig =>
	env.DATA_BACKEND === "sqlite"
		? {
				mode: "BetterAuthJwt",
				contentSigningSecret: required(
					env,
					"BETTER_AUTH_SECRET",
					"The self-host SQL backend signs content URLs with it.",
				),
				signIn: switchOf(resolveSignInEnabled(env.SIGN_IN_ENABLED)),
				selfSignUp: switchOf(
					resolveSelfSignUpEnabled(env.SELF_SIGN_UP_ENABLED),
				),
			}
		: { mode: "GatewayAuthorizer" };

const contentDeliveryDomainFromEnv = (
	env: NodeJS.ProcessEnv,
	auth: AuthConfig,
	publicOrigin: string,
): string => {
	if (auth.mode === "BetterAuthJwt") {
		return optional(env, "CONTENT_DELIVERY_DOMAIN") ?? publicOrigin;
	}
	return required(
		env,
		"CONTENT_DELIVERY_DOMAIN",
		"BodyPartResponse.contentUrl is built from the CloudFront distribution domain (#299); wire it via the API Lambda env (see infra/bin/infra.ts).",
	);
};

export const configFromEnv = (env: NodeJS.ProcessEnv): ApiConfig => {
	const publicOrigin = required(
		env,
		"PUBLIC_ORIGIN",
		"It is the origin the web client is served from.",
	);
	const auth = authFromEnv(env);
	return {
		auth,
		corsAllowedOrigins: commaList(env.CORS_ALLOWED_ORIGINS),
		publicOrigin,
		contentDeliveryDomain: contentDeliveryDomainFromEnv(
			env,
			auth,
			publicOrigin,
		),
		providers: providersFromSettings(providerPlugins, env, logger),
		selfUpdate: optional(env, "REMIT_UPDATE_MANIFEST_URL")
			? "Enabled"
			: "Disabled",
		updateControlDir:
			optional(env, "REMIT_UPDATE_CONTROL_DIR") ?? DEFAULT_UPDATE_CONTROL_DIR,
		// Written out, because the bundle of an image puts its commit in the place
		// of exactly this text (npm-scripts/docker-bundle.mjs).
		commit:
			process.env.REMIT_WORKER_SHA || optional(env, "GITHUB_SHA") || "dev",
		responseValidation: env.STAGE_NAME === "dev" ? "Log" : "Skip",
		// The other half is for the rest of the server.
		textMemoryBytes: getHeapStatistics().heap_size_limit / 2,
		calendarFeedFetch: publicFetch,
	};
};
