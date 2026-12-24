import { randomBytes } from "node:crypto";
import type {
	AccountService as AccountServiceName,
	OAuthStartRequest,
} from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import {
	signInFieldsFor,
	signInProviderOf,
} from "@remit/data-ports/account-sign-in";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { AccountService, ConnectionState } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	type AccountProvider,
	orderServices,
	providerByKey,
	redeemServices,
	type SignInClient,
} from "@remit/mail-oauth-service";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import type { APIGatewayProxyResult } from "aws-lambda";
import type { Context } from "openapi-backend";
import {
	ACCOUNT_SETTINGS_ROUTE,
	type OAuthState,
	oauthRefusalUrl,
	signState,
	verifyState,
} from "../oauth-state.js";
import { type RawApiResponse, rawApiResponse } from "../response.js";
import type { QueueName } from "../service/queues.js";
import {
	canFinish,
	finishedCookie,
	SIGN_IN_SECONDS,
	startAgainPage,
	startedCookie,
} from "../sign-in-browser.js";
import type {
	HandlerContext,
	MicrosoftOAuthOperationIds,
	OAuthOperationIds,
	OperationHandler,
	PublicHandlerContext,
	PublicOperationHandler,
	PublicOperationIds,
} from "../types.js";
import { triggerAccountSyncSafe } from "./account.js";

/**
 * The provider a request is about, from `/accounts/oauth/{provider}/…`.
 * Microsoft's own operations have the same address, with the key written out.
 */
const providerKeyOf = (context: Context): string =>
	context.request.path.split("/accounts/oauth/")[1].split("/")[0];

/** The account that already signs in with this provider for this mailbox. */
const findSignedInAccount = (
	accounts: readonly AccountItem[],
	provider: AccountProvider,
	email: string,
): AccountItem | undefined =>
	accounts.find(
		(account) =>
			!account.deletedAt &&
			signInProviderOf(account) === provider.key &&
			provider.signIn.sameMailbox(account.username, email),
	);

// ─── Web origin helper ───────────────────────────────────────────────────────

export function getWebOrigin(origins: readonly string[]): string {
	// Prefer the first HTTPS origin (production frontend)
	const httpsOrigin = origins.find((o) => o.startsWith("https://"));
	return httpsOrigin ?? origins[0] ?? "https://localhost:3000";
}

const scopeRefusalUrl = (
	webOrigin: string,
	email: string,
	missingServices: readonly AccountServiceName[],
): string => {
	const url = new URL(`${webOrigin}${ACCOUNT_SETTINGS_ROUTE}`);
	url.searchParams.set("oauthError", "scope_not_granted");
	url.searchParams.set("oauthEmail", email);
	url.searchParams.set("missingServices", missingServices.join(","));
	return url.toString();
};

// ─── Handlers ────────────────────────────────────────────────────────────────

export const oauthCallback: PublicOperationHandler<"sync"> = async (
	context: Context,
	ctx: PublicHandlerContext<"sync">,
): Promise<APIGatewayProxyResult> => {
	const webOrigin = getWebOrigin(ctx.config.corsAllowedOrigins);
	const qs = context.request.query as Record<string, string | undefined>;

	// Marked raw so the response formatter forwards the Location header
	// instead of serializing this object as a JSON body. The browser comes back
	// from the provider here, so a dropped Location is a blank page.
	const redirect = (url: string): APIGatewayProxyResult =>
		rawApiResponse({
			statusCode: 302,
			headers: { Location: url },
			body: "",
		});

	// If the provider returned an error, pass it through to the frontend
	if (qs.error) {
		return redirect(oauthRefusalUrl(webOrigin, qs.error));
	}

	const code = qs.code;
	const state = qs.state;

	if (!code || !state) {
		return redirect(oauthRefusalUrl(webOrigin, "missing_params"));
	}

	const providerKey = providerKeyOf(context);
	const loaded = await providerByKey(ctx.config.providers, providerKey)
		.then(({ provider, client }) => {
			if (client) return { provider, client };
			throw new Error(`This instance has no ${provider.name} client`);
		})
		.catch((err: unknown) => {
			logger.error(
				{
					alert: "oauth_callback_failed",
					reason: "config_error",
					provider: providerKey,
					errorName: (err as { name?: string })?.name,
					errorCode:
						(err as { Code?: string })?.Code ??
						(err as { code?: string })?.code,
					error: err,
				},
				"OAuth callback: failed to load OAuth config",
			);
			return null;
		});
	if (loaded === null)
		return redirect(oauthRefusalUrl(webOrigin, "config_error"));
	const { provider, client } = loaded;

	// Verify the HMAC-signed state
	// A bad/expired/forged state is a security-relevant signal (CSRF
	// attempt, clock skew, or a stale callback) — must not be swallowed
	// silently. Warn so it's observable; still redirect the user cleanly.
	const statePayload = await verifyState(state, client.clientSecret).catch(
		(err: unknown) => {
			logger.warn(
				{
					alert: "oauth_callback_failed",
					reason: "invalid_state",
					provider: providerKey,
					errorName: (err as { name?: string })?.name,
					error: err,
				},
				"OAuth callback: state verification failed",
			);
			return null;
		},
	);
	if (statePayload === null)
		return redirect(oauthRefusalUrl(webOrigin, "invalid_state"));

	if (!canFinish(client, statePayload, context.request.cookies)) {
		logger.warn(
			{ provider: providerKey, expiresAt: statePayload.expiresAt },
			"OAuth callback: the sign-in has to start again in this browser",
		);
		return startAgainPage(webOrigin);
	}
	const finish = (url: string): APIGatewayProxyResult =>
		rawApiResponse({
			statusCode: 302,
			headers: {
				Location: url,
				"Set-Cookie": finishedCookie(client, statePayload.nonce),
			},
			body: "",
		});

	const { accountConfigId, services: asked, picked } = statePayload;

	const signedIn = await provider.signIn
		.redeem(code, asked)
		.catch((err: unknown) => {
			logger.error(
				{ provider: providerKey, accountConfigId, error: err },
				"OAuth code exchange failed",
			);
			return null;
		});
	if (signedIn === null)
		return finish(oauthRefusalUrl(webOrigin, "exchange_failed"));

	if (!signedIn.refreshToken) {
		logger.error(
			{ provider: providerKey, accountConfigId },
			"OAuth token exchange returned no refresh_token",
		);
		return finish(oauthRefusalUrl(webOrigin, "exchange_failed"));
	}

	const { email } = signedIn;
	if (!email) {
		logger.error(
			{
				alert: "oauth_callback_failed",
				reason: "missing_email",
				provider: providerKey,
				accountConfigId,
			},
			"OAuth: could not extract email from token claims",
		);
		return finish(oauthRefusalUrl(webOrigin, "missing_email"));
	}

	const { account, accountConfig, secrets } = ctx.client;

	// Signing in again keeps the account and replaces its token, where adding the
	// same mailbox with a password is refused (#635).
	const existing = findSignedInAccount(
		await account.listAllByAccountConfig(accountConfigId),
		provider,
		email,
	);
	const services = orderServices([
		...picked,
		...(existing?.syncedServices ?? []),
	]);

	// The start puts what the account has on in the state when it knows the
	// address. Without one, or with another one picked at the provider, the
	// account turns up only here.
	const grant = await redeemServices(
		provider.signIn.refresh,
		signedIn,
		services.filter((service) => !asked.includes(service)),
	).catch((err: unknown) => {
		logger.error(
			{ provider: providerKey, accountConfigId, error: err },
			"OAuth: redeeming what the account already syncs failed",
		);
		return null;
	});
	if (!grant?.refreshToken)
		return finish(oauthRefusalUrl(webOrigin, "exchange_failed"));

	const { grantedScopes } = grant;
	const grantedServices = provider.signIn.servicesGranted(grantedScopes);
	const missingServices = services.filter(
		(service) => !grantedServices.includes(service),
	);
	if (missingServices.length > 0) {
		logger.warn(
			{
				alert: "oauth_callback_failed",
				reason: "scope_not_granted",
				provider: providerKey,
				accountConfigId,
				missingServices,
				grantedScopes,
			},
			"OAuth callback: granted scopes lack a requested service",
		);
		return finish(scopeRefusalUrl(webOrigin, email, missingServices));
	}

	// Ensure the account config row exists for this user
	await ensureAccountConfig(accountConfig, accountConfigId);

	// Encrypt the refresh token
	const tokenPayload = await secrets.encrypt(grant.refreshToken);
	const oauthRefreshTokenHash = JSON.stringify(
		serializeEncryptedPayload(tokenPayload),
	);
	const oauthTokenUpdatedAt = Date.now();

	if (!provider.mail) throw new Error(`${provider.name} has no mail servers`);
	const { imap, smtp } = provider.mail;
	const mailServers = {
		imapHost: imap.host,
		imapPort: imap.port,
		imapTls: imap.tls,
		imapStartTls: imap.startTls,
		smtpHost: smtp.host,
		smtpPort: smtp.port,
		smtpTls: smtp.tls,
		smtpStartTls: smtp.startTls,
	};

	let accountId: string;

	if (existing) {
		// Reconnect: store the token and the provider's mail servers, and clear any
		// reauth_required state
		const updated = await account.update(
			existing.accountId,
			{
				oauthRefreshTokenHash,
				oauthTokenUpdatedAt,
				syncedServices: services,
				grantedScopes,
				...mailServers,
				connectionState: ConnectionState.NotAuthenticated,
			},
			["lastError"] as never,
		);
		accountId = updated.accountId;
		// biome-ignore lint/plugin/no-logger-info: OAuth reconnect is an audit-grade signal
		logger.info(
			{ provider: providerKey, accountConfigId, accountId },
			"OAuth reconnect: refresh token updated",
		);
	} else {
		const newAccount = await account.create({
			accountConfigId,
			email,
			username: email,
			...signInFieldsFor(provider.key),
			providerAccountId: grant.providerAccountId,
			syncedServices: services,
			grantedScopes,
			oauthRefreshTokenHash,
			oauthTokenUpdatedAt,
			...mailServers,
			smtpEnabled: true,
			isActive: true,
			connectionState: ConnectionState.NotAuthenticated,
		});
		accountId = newAccount.accountId;
		// biome-ignore lint/plugin/no-logger-info: OAuth account creation is an audit-grade signal
		logger.info(
			{ provider: providerKey, accountConfigId, accountId },
			"OAuth: new account created",
		);
	}

	if (services.includes(AccountService.Mail)) {
		await triggerAccountSyncSafe(ctx.client, accountId);
	}

	return finish(
		`${webOrigin}${ACCOUNT_SETTINGS_ROUTE}?connected=${encodeURIComponent(accountId)}`,
	);
};

export interface SignInNotConfigured {
	statusCode: 501;
	body: { code: "not_configured"; message: string };
}

/**
 * An instance without a client answers the start of a Microsoft sign-in with a
 * refusal the onboarding wizard can show. The app offers that one everywhere,
 * and any other provider only where it has a client.
 */
const signInNotConfigured = ({
	name,
}: AccountProvider): SignInNotConfigured => ({
	statusCode: 501,
	body: {
		code: "not_configured",
		message: `${name} sign-in is not configured on this instance; connect the account with an app password instead.`,
	},
});

const startSignIn = async (
	context: Context,
	ctx: HandlerContext,
	provider: AccountProvider,
	client: SignInClient,
): Promise<RawApiResponse> => {
	const accountConfigId = ctx.identity.accountConfigId;

	const { email, services: picked = [AccountService.Mail] } = context.request
		.requestBody as OAuthStartRequest;
	const notOffered = picked.filter(
		(service) => !client.services.includes(service),
	);
	if (notOffered.length > 0) {
		const refusal = new BadRequestError(
			`This instance does not offer ${notOffered.join(", ")} through ${provider.name}.`,
		);
		refusal.publicApiError = { code: "service_not_offered" };
		throw refusal;
	}

	// A new sign-in turns nothing off, so it also asks for what the account
	// already syncs.
	const existing =
		email &&
		findSignedInAccount(
			await ctx.client.account.listAllByAccountConfig(accountConfigId),
			provider,
			email,
		);
	const services = orderServices([
		...picked,
		...(existing ? existing.syncedServices : []),
	]);

	const nonce = randomBytes(16).toString("hex");
	const statePayload: OAuthState = {
		accountConfigId,
		nonce,
		expiresAt: Date.now() + SIGN_IN_SECONDS * 1000,
		services,
		picked,
	};

	const state = await signState(statePayload, client.clientSecret);

	const authorizationUrl = provider.signIn.authorizationUrl({
		state,
		services,
		email,
	});

	// biome-ignore lint/plugin/no-logger-info: OAuth initiation is an audit-grade signal
	logger.info(
		{ provider: provider.key, accountConfigId, services },
		"OAuth start initiated",
	);

	return rawApiResponse({
		statusCode: 200,
		headers: {
			"Content-Type": "application/json",
			"Set-Cookie": startedCookie(client, nonce),
		},
		body: JSON.stringify({ authorizationUrl }),
	});
};

export const MicrosoftOAuthOperations = {
	MicrosoftOAuthOperations_microsoftOAuthStart: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<RawApiResponse | SignInNotConfigured> => {
		const { provider, client } = await providerByKey(
			ctx.config.providers,
			providerKeyOf(context),
		);
		if (!client) return signInNotConfigured(provider);
		return startSignIn(context, ctx, provider, client);
	},
} satisfies Record<
	Exclude<MicrosoftOAuthOperationIds, PublicOperationIds>,
	OperationHandler<MicrosoftOAuthOperationIds, QueueName>
>;

export const OAuthOperations = {
	OAuthOperations_oauthStart: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<RawApiResponse> => {
		const key = providerKeyOf(context);
		const listed = (await ctx.config.providers()).find(
			({ provider }) => provider.key === key,
		);
		if (!listed?.client) {
			throw new NotFoundError(`Nobody can sign in with "${key}" here`);
		}
		return startSignIn(context, ctx, listed.provider, listed.client);
	},
} satisfies Record<
	Exclude<OAuthOperationIds, PublicOperationIds>,
	OperationHandler<OAuthOperationIds, QueueName>
>;
