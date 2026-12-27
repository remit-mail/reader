import { randomBytes } from "node:crypto";
import type {
	AccountResponse,
	OAuthStartRequest,
} from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { AccountService } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	type AccountProvider,
	type ListedProvider,
	offeredServices,
	orderServices,
	providerByKey,
	type SignInClient,
	type SignInOutcome,
	signInReturnUrl,
} from "@remit/mail-oauth-service";
import type { APIGatewayProxyResult } from "aws-lambda";
import type { Context } from "openapi-backend";
import {
	ACCOUNT_SETTINGS_ROUTE,
	type OAuthState,
	signState,
	verifyState,
} from "../oauth-state.js";
import { type RawApiResponse, rawApiResponse } from "../response.js";
import {
	disconnectSignInFor,
	sendWaitingForPasswordSafe,
	triggerAccountSyncSafe,
	triggerCalendarSyncSafe,
} from "../service/account-operations.js";
import type { QueueName } from "../service/queues.js";
import {
	addressOf,
	connectAccount,
	hasAddress,
	servicesOfSignIn,
	takesSignInOf,
} from "../service/sign-in.js";
import {
	canFinish,
	finishedCookie,
	SIGN_IN_SECONDS,
	startAgainPage,
	startedCookie,
} from "../sign-in-browser.js";
import type {
	AccountSignInOperationIds,
	HandlerContext,
	MicrosoftOAuthOperationIds,
	OAuthOperationIds,
	OperationHandler,
	PublicHandlerContext,
	PublicOperationHandler,
	PublicOperationIds,
} from "../types.js";

/**
 * The provider a request is about, from `/accounts/oauth/{provider}/…`.
 * Microsoft's own operations have the same address, with the key written out.
 */
const providerKeyOf = (context: Context): string =>
	context.request.path.split("/accounts/oauth/")[1].split("/")[0];

// ─── Web origin helper ───────────────────────────────────────────────────────

export function getWebOrigin(origins: readonly string[]): string {
	// Prefer the first HTTPS origin (production frontend)
	const httpsOrigin = origins.find((o) => o.startsWith("https://"));
	return httpsOrigin ?? origins[0] ?? "https://localhost:3000";
}

// ─── Handlers ────────────────────────────────────────────────────────────────

export const oauthCallback: PublicOperationHandler<
	"sync" | "calendar" | "smtp"
> = async (
	context: Context,
	ctx: PublicHandlerContext<"sync" | "calendar" | "smtp">,
): Promise<APIGatewayProxyResult> => {
	const providerKey = providerKeyOf(context);
	const qs = context.request.query as Record<string, string | undefined>;

	// Marked raw so the response formatter forwards the Location header
	// instead of serializing this object as a JSON body. The browser comes back
	// from the provider here, so a dropped Location is a blank page.
	const comeBack = (
		outcome: SignInOutcome,
		cookie?: string,
	): APIGatewayProxyResult =>
		rawApiResponse({
			statusCode: 302,
			headers: {
				Location: signInReturnUrl(
					`${getWebOrigin(ctx.config.corsAllowedOrigins)}${ACCOUNT_SETTINGS_ROUTE}`,
					providerKey,
					outcome,
				),
				...(cookie && { "Set-Cookie": cookie }),
			},
			body: "",
		});
	const refuse = (code: string) => comeBack({ kind: "Refused", code });

	// If the provider returned an error, pass it through to the frontend
	if (qs.error) {
		return refuse(qs.error);
	}

	const code = qs.code;
	const state = qs.state;

	if (!code || !state) {
		return refuse("missing_params");
	}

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
	if (loaded === null) return refuse("config_error");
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
	if (statePayload === null) return refuse("invalid_state");

	if (
		statePayload.provider !== providerKey ||
		!canFinish(client, statePayload, context.request.cookies)
	) {
		logger.warn(
			{ provider: providerKey, expiresAt: statePayload.expiresAt },
			"OAuth callback: the sign-in has to start again in this browser",
		);
		return startAgainPage(getWebOrigin(ctx.config.corsAllowedOrigins));
	}
	const finish = (outcome: SignInOutcome) =>
		comeBack(outcome, finishedCookie(client, statePayload.nonce));
	const finishRefused = (code: string) => finish({ kind: "Refused", code });

	const { accountConfigId, services: asked } = statePayload;
	await ensureAccountConfig(ctx.client.accountConfig, accountConfigId);

	const signedIn = await provider.signIn
		.redeem(code, asked)
		.catch((err: unknown) => {
			logger.error(
				{ provider: providerKey, accountConfigId, error: err },
				"OAuth code exchange failed",
			);
			return null;
		});
	if (signedIn === null) return finishRefused("exchange_failed");

	if (!signedIn.refreshToken) {
		logger.error(
			{ provider: providerKey, accountConfigId },
			"OAuth token exchange returned no refresh_token",
		);
		return finishRefused("exchange_failed");
	}

	// Also empty when the provider hasn't verified it.
	if (!signedIn.email) {
		logger.error(
			{
				alert: "oauth_callback_failed",
				reason: "missing_email",
				provider: providerKey,
				accountConfigId,
			},
			"OAuth: could not extract email from token claims",
		);
		return finishRefused("missing_email");
	}

	const outcome = await connectAccount(
		ctx.client,
		provider,
		statePayload,
		signedIn,
	);
	if (outcome.kind !== "Connected") return finish(outcome);

	const { account, missing } = outcome;
	if (servicesOfSignIn(account).includes(AccountService.Mail)) {
		await triggerAccountSyncSafe(ctx.client, account.accountId);
		await sendWaitingForPasswordSafe(ctx.client, account.accountId);
	}
	await triggerCalendarSyncSafe(ctx.client, account);
	return finish({ kind: "Connected", accountId: account.accountId, missing });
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

/** The account a start is about, by its id or by its address. */
const startedAccount = (
	accounts: readonly AccountItem[],
	provider: AccountProvider,
	{ accountId, email }: OAuthStartRequest,
): AccountItem | undefined => {
	if (!accountId) {
		const usable = accounts.filter(
			(account) =>
				email !== undefined &&
				takesSignInOf(account, provider) &&
				hasAddress(account, provider, email),
		);
		return usable.find(linkedProviderOf) ?? usable[0];
	}
	const account = accounts.find(
		(candidate) => candidate.accountId === accountId && !candidate.deletedAt,
	);
	if (!account) throw new NotFoundError(`Account not found: ${accountId}`);
	if (!takesSignInOf(account, provider)) {
		const refusal = new BadRequestError(
			`${account.email} already signs in with another provider.`,
		);
		refusal.publicApiError = { code: "other_provider" };
		throw refusal;
	}
	return account;
};

const startSignIn = async (
	context: Context,
	ctx: HandlerContext,
	listed: ListedProvider & { client: SignInClient },
): Promise<RawApiResponse> => {
	const { provider, client } = listed;
	const accountConfigId = ctx.identity.accountConfigId;

	const request = context.request.requestBody as OAuthStartRequest;
	const {
		email,
		accountId,
		services: picked = [AccountService.Mail],
	} = request;
	const offered = offeredServices(listed);
	const notOffered = picked.filter((service) => !offered.includes(service));
	if (notOffered.length > 0) {
		const refusal = new BadRequestError(
			`This instance does not offer ${notOffered.join(", ")} through ${provider.name}.`,
		);
		refusal.publicApiError = { code: "service_not_offered" };
		throw refusal;
	}

	// A new sign-in turns nothing off, so it also asks for what the account
	// already syncs.
	const existing = startedAccount(
		await ctx.client.account.listAllByAccountConfig(accountConfigId),
		provider,
		request,
	);
	const services = orderServices([
		...picked,
		...(existing ? servicesOfSignIn(existing) : []),
	]);

	const nonce = randomBytes(16).toString("hex");
	const statePayload: OAuthState = {
		accountConfigId,
		nonce,
		expiresAt: Date.now() + SIGN_IN_SECONDS * 1000,
		provider: provider.key,
		services,
		picked,
		...(accountId && { accountId }),
	};

	const state = await signState(statePayload, client.clientSecret);

	const authorizationUrl = provider.signIn.authorizationUrl({
		state,
		services,
		email: email ?? (existing && addressOf(existing)),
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
		return startSignIn(context, ctx, { provider, client });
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
		return startSignIn(context, ctx, {
			provider: listed.provider,
			client: listed.client,
		});
	},
} satisfies Record<
	Exclude<OAuthOperationIds, PublicOperationIds>,
	OperationHandler<OAuthOperationIds, QueueName>
>;

export const AccountSignInOperations = {
	AccountSignInOperations_disconnectSignIn: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<AccountResponse> => {
		const { accountId } = context.request.params as { accountId: string };
		const { confirmation } = context.request.query as {
			confirmation?: string;
		};
		return disconnectSignInFor(
			ctx.client,
			ctx.identity.accountConfigId,
			accountId,
			confirmation,
		);
	},
} satisfies Record<
	AccountSignInOperationIds,
	OperationHandler<AccountSignInOperationIds, QueueName>
>;
