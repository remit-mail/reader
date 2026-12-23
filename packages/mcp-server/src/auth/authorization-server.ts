import {
	DEVICE_CODE_GRANT_TYPE,
	getOAuthProviderApi,
	type OAuthOptions,
	oauthDeviceAuthorization,
	oauthProvider,
	oauthProviderAuthServerMetadata,
	type Scope,
} from "@better-auth/oauth-provider";
import {
	ACCOUNT_DISABLED,
	type AuditRecord,
	CLIENT_IP_HEADER,
	SIGN_IN_DISABLED,
} from "@remit/auth-service/constants";
import {
	type BetterAuthOptions,
	type BetterAuthPlugin,
	betterAuth,
	type GenericEndpointContext,
	generateId,
	type User,
} from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	createAuthMiddleware,
	formCsrfMiddleware,
	isAPIError,
	sessionMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { jwt } from "better-auth/plugins";
import { serializeSignedCookie } from "better-call";
import { z } from "zod";
import { approveDevice, denyDevice } from "./device-decision.js";
import type { McpDatabase } from "./mcp-database.js";
import {
	MCP_OPERATOR_SCOPE,
	MCP_SCOPES,
	OFFLINE_ACCESS_SCOPE,
} from "./scopes.js";
import type { TokenVerifier } from "./token-verifier.js";

export const AUTH_BASE_PATH = "/auth";
export const LOGIN_PATH = "/login";
export const CONSENT_PATH = "/consent";
export const DEVICE_PATH = "/device";
export const CONNECTED_APPS_PATH = "/apps";
export const MCP_PATH = "/mcp";
/** The API for the command line. A token for it opens nothing else. */
export const API_PATH = "/mcp/api";
export const PROTECTED_RESOURCE_METADATA_PATH =
	"/.well-known/oauth-protected-resource";
export const SIGN_IN_PATH = "/mcp/sign-in";
export const CONNECTED_APPS_API_PATH = "/mcp/connected-apps";
export const REVOKE_CLIENT_API_PATH = "/mcp/revoke-client";
export const JWKS_PATH = "/jwks";
export const OAUTH2_PATH_PREFIX = "/oauth2/";
export const DEVICE_CODE_PATH = "/device/code";
export const DEVICE_APPROVE_PATH = "/device/approve";
export const DEVICE_DENY_PATH = "/device/deny";

export const DEVICE_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
export const BROWSER_TOKEN_TTL_SECONDS = 60 * 60;
// The library wants an end, and a command line stays signed in until somebody
// ends it. Every use moves this end again.
export const COMMAND_LINE_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REFUSED_REDIRECT_SCHEMES = new Set([
	"javascript:",
	"data:",
	"file:",
	"vbscript:",
]);

const isPermittedRedirectUri = (uri: string): boolean => {
	if (!URL.canParse(uri) || uri.includes("#")) return false;
	const url = new URL(uri);
	if (url.username !== "" || url.password !== "") return false;
	if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
	return !REFUSED_REDIRECT_SCHEMES.has(url.protocol);
};

export interface McpAuthConfig {
	origin: string;
	secret: string;
	signInEnabled: boolean;
}

export type McpSignInResult = { ok: true; userId: string } | { ok: false };

export interface McpSubject {
	id: string;
}

export type McpBrowserAuth =
	| { signIn(email: string, password: string): Promise<McpSignInResult> }
	| { subjectOf(headers: Headers): Promise<McpSubject | undefined> };

export interface McpIdentity {
	isDisabled(userId: string): Promise<boolean>;
	isOperator(userId: string): Promise<boolean>;
	audit(record: AuditRecord): Promise<void>;
	browser: McpBrowserAuth;
}

export const mcpResource = (origin: string): string => `${origin}${MCP_PATH}`;
export const apiResource = (origin: string): string => `${origin}${API_PATH}`;

const modelNames = {
	oauthClient: { modelName: "mcp_oauth_client" },
	oauthResource: { modelName: "mcp_oauth_resource" },
	oauthClientResource: { modelName: "mcp_oauth_client_resource" },
	oauthRefreshToken: { modelName: "mcp_oauth_refresh_token" },
	oauthAccessToken: { modelName: "mcp_oauth_access_token" },
	oauthConsent: { modelName: "mcp_oauth_consent" },
	oauthClientAssertion: { modelName: "mcp_oauth_client_assertion" },
};

const deviceTokenTtl = (
	resources: readonly string[] | undefined,
	origin: string,
): number =>
	resources?.includes(apiResource(origin))
		? COMMAND_LINE_TOKEN_TTL_SECONDS
		: DEVICE_TOKEN_TTL_SECONDS;

const buildOAuthOptions = (origin: string): OAuthOptions<Scope[]> => {
	const resource = mcpResource(origin);
	return {
		schema: modelNames,
		scopes: [...MCP_SCOPES, MCP_OPERATOR_SCOPE, OFFLINE_ACCESS_SCOPE],
		grantTypes: ["authorization_code", "refresh_token"],
		// A refreshable token stays short; the device flow, which a static
		// header carries and nothing refreshes, gets the long default. Every
		// browser authorization is made refreshable by the authorize hook.
		// Rotation starts a fresh inactivity window for every refresh token.
		accessTokenExpiresIn: DEVICE_TOKEN_TTL_SECONDS,
		refreshTokenExpiresIn: DEVICE_TOKEN_TTL_SECONDS,
		scopeExpirations: {
			[OFFLINE_ACCESS_SCOPE]: `${BROWSER_TOKEN_TTL_SECONDS}s`,
		},
		loginPage: `${origin}${LOGIN_PATH}`,
		consentPage: `${origin}${CONSENT_PATH}`,
		allowDynamicClientRegistration: true,
		allowUnauthenticatedClientRegistration: true,
		clientRegistrationDefaultApplicationType: "infer",
		resources: [
			{ identifier: resource, name: "remit mail" },
			{ identifier: apiResource(origin), name: "remit API" },
		],
		clientRegistrationDefaultResources: [resource],
		clientRegistrationAllowedResources: [apiResource(origin)],
	};
};

const redirectUrisOf = (body: unknown): unknown[] => {
	if (typeof body !== "object" || body === null) return [];
	const uris = (body as { redirect_uris?: unknown }).redirect_uris;
	return Array.isArray(uris) ? uris : [];
};

const grantTypesOf = (body: unknown): unknown[] => {
	if (typeof body !== "object" || body === null) return [];
	const grantTypes = (body as { grant_types?: unknown }).grant_types;
	return Array.isArray(grantTypes) ? grantTypes : [];
};

const isDeviceOnlyClient = (body: unknown): boolean => {
	const grantTypes = grantTypesOf(body);
	return (
		grantTypes.includes(DEVICE_CODE_GRANT_TYPE) &&
		!grantTypes.includes("authorization_code")
	);
};

const asksForApi = (body: unknown, origin: string): boolean => {
	if (typeof body !== "object" || body === null) return false;
	const { resources } = body as { resources?: unknown };
	return Array.isArray(resources) && resources.includes(apiResource(origin));
};

const withOfflineAccess = (query: Record<string, unknown>) => {
	if (typeof query.scope !== "string") return query;
	const scopes = query.scope.split(" ").filter((scope) => scope.length > 0);
	if (scopes.includes(OFFLINE_ACCESS_SCOPE)) return query;
	return { ...query, scope: [...scopes, OFFLINE_ACCESS_SCOPE].join(" ") };
};

interface DeviceCodeRow {
	id: string;
	oauthClientId: string | null;
	scope: string | null;
	resources: string[] | null;
}

const deviceCodeOf = async (
	ctx: GenericEndpointContext,
	userCode: string,
	userId: string,
): Promise<DeviceCodeRow | null> => {
	const find = (value: string) =>
		ctx.context.adapter.findOne<DeviceCodeRow>({
			model: "deviceCode",
			where: [
				{ field: "userCode", value },
				{ field: "userId", value: userId },
			],
		});
	return (
		(await find(userCode)) ??
		(await find(userCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()))
	);
};

const hasResource = (fields: unknown): boolean =>
	typeof fields === "object" &&
	fields !== null &&
	(fields as { resource?: unknown }).resource !== undefined;

interface ConsentRow {
	clientId: string;
	scopes: string[];
	createdAt: Date;
}

interface ClientRow {
	name: string | null;
}

interface ConnectedApp {
	clientId: string;
	clientName: string;
	scopes: string[];
	connectedAt: Date;
}

const grantOf = (userId: string, clientId: string) => [
	{ field: "userId", value: userId },
	{ field: "clientId", value: clientId },
];

const disconnect = async (
	{ context: { adapter } }: GenericEndpointContext,
	userId: string,
	clientId: string,
): Promise<void> => {
	const grant = grantOf(userId, clientId);
	const revoked = new Date();
	await adapter.deleteMany({ model: "oauthConsent", where: grant });
	await adapter.updateMany({
		model: "oauthRefreshToken",
		where: grant,
		update: { revoked },
	});
	await adapter.updateMany({
		model: "oauthAccessToken",
		where: grant,
		update: { revoked },
	});
};

const refuseDisabled = async (
	identity: McpIdentity,
	userId: string,
	headers: Headers | undefined,
): Promise<void> => {
	if (!(await identity.isDisabled(userId))) return;
	await identity.audit({
		actor: userId,
		target: userId,
		action: "SignInRefusedDisabled",
		outcome: "RefusedDisabled",
		clientIp: headers?.get(CLIENT_IP_HEADER) ?? "unknown",
	});
	throw new APIError("FORBIDDEN", { ...ACCOUNT_DISABLED });
};

const signInEndpoint = (
	signIn: (email: string, password: string) => Promise<McpSignInResult>,
	identity: McpIdentity,
) =>
	createAuthEndpoint(
		SIGN_IN_PATH,
		{
			method: "POST",
			body: z.object({
				email: z.string(),
				password: z.string(),
				oauth_query: z.string().optional(),
			}),
		},
		async (ctx) => {
			const result = await signIn(ctx.body.email, ctx.body.password);
			if (!result.ok) {
				throw new APIError("UNAUTHORIZED", {
					message: "Invalid email or password",
				});
			}
			await refuseDisabled(identity, result.userId, ctx.request?.headers);
			const user = await ctx.context.internalAdapter.findUserById(
				result.userId,
			);
			if (!user) {
				throw new APIError("UNAUTHORIZED", {
					message: "Invalid email or password",
				});
			}
			const session = await ctx.context.internalAdapter.createSession(user.id);
			await setSessionCookie(ctx, { session, user });
			return ctx.json(
				ctx.query?.remitRestart
					? {
							redirect: true,
							url: `${ctx.context.baseURL}/oauth2/authorize?${ctx.query.remitRestart}`,
						}
					: { redirect: false },
			);
		},
	);

const isAlwaysServed = (path: string): boolean =>
	path === JWKS_PATH || path.startsWith("/.well-known/");

const BROWSER_PATHS: ReadonlySet<string> = new Set([
	"/oauth2/authorize",
	"/oauth2/consent",
	"/oauth2/public-client",
	DEVICE_PATH,
	DEVICE_APPROVE_PATH,
	DEVICE_DENY_PATH,
	CONNECTED_APPS_API_PATH,
	REVOKE_CLIENT_API_PATH,
]);

const subjectSession = (
	subjectOf: (headers: Headers) => Promise<McpSubject | undefined>,
	identity: McpIdentity,
) => ({
	matcher: (ctx: { path?: string }) => BROWSER_PATHS.has(ctx.path ?? ""),
	handler: createAuthMiddleware(async (ctx) => {
		const subject = await subjectOf(ctx.headers ?? new Headers());
		if (!subject) {
			throw new APIError("UNAUTHORIZED", {
				message: "The host named no signed-in user",
			});
		}
		await refuseDisabled(identity, subject.id, ctx.headers);
		const { adapter, internalAdapter } = ctx.context;
		const now = new Date();
		const user =
			(await internalAdapter.findUserById(subject.id)) ??
			(await adapter.create<Record<string, unknown>, User>({
				model: "user",
				data: {
					id: subject.id,
					email: `${subject.id}@subject.invalid`,
					name: subject.id,
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				},
				forceAllowId: true,
			}));
		const live = (await internalAdapter.listSessions(user.id)).find(
			(session) => session.expiresAt > now,
		);
		const session = live ?? (await internalAdapter.createSession(user.id));
		ctx.context.session = { session, user };
		if (ctx.path !== DEVICE_PATH) return;
		// The claim reads the session from the store again, through the signed
		// cookie. Ours replaces any the browser sent.
		const cookie = await serializeSignedCookie(
			ctx.context.authCookies.sessionToken.name,
			session.token,
			ctx.context.secret,
		);
		return { context: { headers: new Headers({ cookie }) } };
	}),
});

const remitMcpBridge = (
	identity: McpIdentity,
	origin: string,
	oauthOptions: OAuthOptions<Scope[]>,
	signInEnabled: boolean,
) => {
	const resource = mcpResource(origin);
	return {
		id: "remit-mcp",
		endpoints: {
			...("signIn" in identity.browser
				? { remitMcpSignIn: signInEndpoint(identity.browser.signIn, identity) }
				: {}),
			remitMcpVerifyAccessToken: createAuthEndpoint(
				"/mcp/verify-access-token",
				{
					method: "POST",
					body: z.object({ token: z.string(), resource: z.string() }),
					metadata: { SERVER_ONLY: true },
				},
				async (ctx) => {
					if (!signInEnabled) {
						throw new APIError("UNAUTHORIZED", {
							error: "invalid_token",
							error_description: "Sign-in is disabled on this server",
						});
					}
					const payload = await getOAuthProviderApi(
						ctx,
						oauthOptions,
					).requireActiveAccessToken(ctx.body.token);
					const clientId = payload.azp ?? payload.client_id;
					if (typeof payload.sub !== "string" || typeof clientId !== "string") {
						throw new APIError("UNAUTHORIZED", { error: "invalid_token" });
					}
					// Before anything is renewed, so the wrong door never moves the end
					// of a token. A token for both would open neither.
					if (payload.aud !== ctx.body.resource) {
						throw new APIError("UNAUTHORIZED", {
							error: "invalid_token",
							error_description: "The access token is for a different resource",
						});
					}
					const consent = await ctx.context.adapter.findOne({
						model: "oauthConsent",
						where: grantOf(payload.sub, clientId),
					});
					if (!consent) {
						throw new APIError("UNAUTHORIZED", {
							error: "invalid_token",
							error_description: "The user disconnected this client",
						});
					}
					if (await identity.isDisabled(payload.sub)) {
						throw new APIError("UNAUTHORIZED", {
							error: "invalid_token",
							error_description: "The account is disabled",
						});
					}
					if (
						!(typeof payload.scope === "string" ? payload.scope : "")
							.split(" ")
							.includes(OFFLINE_ACCESS_SCOPE)
					) {
						const token = await getOAuthProviderApi(
							ctx,
							oauthOptions,
						).hashToken(ctx.body.token, "access_token");
						await ctx.context.adapter.updateMany({
							model: "oauthAccessToken",
							where: [
								{ field: "token", value: token },
								{ field: "revoked", value: null },
							],
							update: {
								expiresAt: new Date(
									Date.now() +
										deviceTokenTtl([ctx.body.resource], origin) * 1000,
								),
							},
						});
					}
					if (typeof payload.sid === "string") {
						await ctx.context.adapter.update({
							model: "session",
							where: [{ field: "id", value: payload.sid }],
							update: {
								expiresAt: new Date(
									Date.now() + DEVICE_TOKEN_TTL_SECONDS * 1000,
								),
							},
						});
					}
					return ctx.json(payload);
				},
			),
			remitMcpConnectedApps: createAuthEndpoint(
				CONNECTED_APPS_API_PATH,
				{ method: "GET", use: [sessionMiddleware] },
				async (ctx) => {
					const consents = await ctx.context.adapter.findMany<ConsentRow>({
						model: "oauthConsent",
						where: [{ field: "userId", value: ctx.context.session.user.id }],
					});
					const apps = new Map<string, ConnectedApp>();
					for (const consent of consents) {
						const known = apps.get(consent.clientId);
						if (known) {
							known.scopes = [...new Set([...known.scopes, ...consent.scopes])];
							continue;
						}
						const client = await ctx.context.adapter.findOne<ClientRow>({
							model: "oauthClient",
							where: [{ field: "clientId", value: consent.clientId }],
						});
						apps.set(consent.clientId, {
							clientId: consent.clientId,
							clientName: client?.name ?? consent.clientId,
							scopes: consent.scopes,
							connectedAt: consent.createdAt,
						});
					}
					return ctx.json({ apps: [...apps.values()] });
				},
			),
			remitMcpRevokeClient: createAuthEndpoint(
				REVOKE_CLIENT_API_PATH,
				{
					method: "POST",
					use: [sessionMiddleware],
					body: z.object({ client_id: z.string().min(1) }),
				},
				async (ctx) => {
					await disconnect(
						ctx,
						ctx.context.session.user.id,
						ctx.body.client_id,
					);
					return ctx.json({ revoked: true });
				},
			),
		},
		hooks: {
			before: [
				{
					// The router checks the origin only of a request with a cookie, and a
					// host may name the person without one.
					matcher: (ctx) =>
						ctx.method === "POST" && BROWSER_PATHS.has(ctx.path ?? ""),
					handler: formCsrfMiddleware,
				},
				...("subjectOf" in identity.browser
					? [subjectSession(identity.browser.subjectOf, identity)]
					: []),
				{
					matcher: (ctx) => ctx.path === "/oauth2/authorize",
					handler: createAuthMiddleware(async (ctx) => {
						const query = withOfflineAccess(ctx.query ?? {});
						// The provider still checks recorded consent, scopes and resources.
						if (typeof query.prompt === "string") {
							query.prompt = query.prompt
								.split(" ")
								.filter((value) => value !== "consent")
								.join(" ");
						}
						return {
							context: {
								query: hasResource(query) ? query : { ...query, resource },
							},
						};
					}),
				},
				{
					matcher: (ctx) =>
						ctx.path === "/oauth2/token" && !hasResource(ctx.body),
					handler: createAuthMiddleware(async (ctx) => ({
						context: { body: { ...ctx.body, resource } },
					})),
				},
				{
					matcher: (ctx) =>
						ctx.path === DEVICE_CODE_PATH && !hasResource(ctx.body),
					handler: createAuthMiddleware(async (ctx) => ({
						context: { body: { ...ctx.body, resource } },
					})),
				},
				{
					matcher: (ctx) => ctx.path === "/oauth2/register",
					handler: createAuthMiddleware(async (ctx) => {
						const uris = redirectUrisOf(ctx.body);
						const refused = uris.find(
							(uri) => typeof uri !== "string" || !isPermittedRedirectUri(uri),
						);
						const missing = uris.length === 0 && !isDeviceOnlyClient(ctx.body);
						if (missing || refused !== undefined) {
							throw new APIError("BAD_REQUEST", {
								error: "invalid_redirect_uri",
								error_description:
									"redirect_uris must be absolute https or private-use scheme URIs, or http on localhost, 127.0.0.1 or [::1], with no fragment or credentials",
							});
						}
						// Any other grant could give an API token to a browser sign-in, or
						// one that a refresh keeps alive.
						const grantTypes = grantTypesOf(ctx.body);
						if (
							asksForApi(ctx.body, origin) &&
							!(
								grantTypes.length === 1 &&
								grantTypes[0] === DEVICE_CODE_GRANT_TYPE
							)
						) {
							throw new APIError("BAD_REQUEST", {
								error: "invalid_client_metadata",
								error_description: `A client of ${apiResource(origin)} signs in with a device code only`,
							});
						}
					}),
				},
				{
					// `remit logout`. The provider deletes the token and leaves the
					// entry in the connected apps.
					matcher: (ctx) => ctx.path === "/oauth2/revoke",
					handler: createAuthMiddleware(async (ctx) => {
						if (typeof ctx.body?.token !== "string") return;
						const token = await getOAuthProviderApi(
							ctx,
							oauthOptions,
						).hashToken(ctx.body.token, "access_token");
						const grant = await ctx.context.adapter.findOne<{
							userId: string;
							clientId: string;
							resources: string[] | null;
						}>({
							model: "oauthAccessToken",
							where: [{ field: "token", value: token }],
						});
						if (
							grant?.clientId === ctx.body.client_id &&
							grant?.resources?.includes(apiResource(origin))
						) {
							await disconnect(ctx, grant.userId, grant.clientId);
						}
					}),
				},
			],
			after: [
				{
					matcher: (ctx) =>
						ctx.path === "/oauth2/token" &&
						ctx.body?.grant_type === "refresh_token",
					handler: createAuthMiddleware(async (ctx) => {
						if (isAPIError(ctx.context.returned)) return;
						const token = await getOAuthProviderApi(
							ctx,
							oauthOptions,
						).hashToken(ctx.body.refresh_token, "refresh_token");
						const refresh = await ctx.context.adapter.findOne<{
							sessionId: string | null;
						}>({
							model: "oauthRefreshToken",
							where: [{ field: "token", value: token }],
						});
						if (!refresh?.sessionId) return;
						await ctx.context.adapter.update({
							model: "session",
							where: [{ field: "id", value: refresh.sessionId }],
							update: {
								expiresAt: new Date(
									Date.now() + DEVICE_TOKEN_TTL_SECONDS * 1000,
								),
							},
						});
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
};

/**
 * The kill switch on the connector's own better-auth instance: with
 * `SIGN_IN_ENABLED` off every path but the JWKS and the server metadata is
 * refused, so no one signs in, consents or exchanges a token.
 */
const signInGate = (signInEnabled: boolean) =>
	createAuthMiddleware(async (ctx) => {
		if (signInEnabled || isAlwaysServed(ctx.path)) {
			const raw = ctx.body?.oauth_query;
			if (typeof raw !== "string" || !raw) return;
			const query = new URLSearchParams(raw);
			const exp = query.get("exp");
			if (
				exp === null ||
				!Number.isFinite(Number(exp)) ||
				Number(exp) * 1000 >= Date.now()
			)
				return;
			for (const key of ["sig", "exp", "ba_iat", "ba_pl", "ba_param"])
				query.delete(key);
			const url = `${ctx.context.baseURL}/oauth2/authorize?${query}`;
			delete ctx.body.oauth_query;
			if (ctx.path === "/oauth2/consent")
				return ctx.json({ redirect: true, url });
			return {
				context: { query: { ...ctx.query, remitRestart: query.toString() } },
			};
		}
		throw new APIError("FORBIDDEN", { ...SIGN_IN_DISABLED });
	});

// Every refusal reads the same, so a decision never tells whether a code that
// somebody else holds, or nobody has opened, exists.
const decisionEndpoint = <Path extends string>(
	path: Path,
	decide: (code: DeviceCodeRow, userId: string) => Promise<boolean>,
) =>
	createAuthEndpoint(
		path,
		{
			method: "POST",
			use: [sessionMiddleware],
			body: z.object({ userCode: z.string() }),
		},
		async (ctx) => {
			const userId = ctx.context.session.user.id;
			const code = await deviceCodeOf(ctx, ctx.body.userCode, userId);
			if (!code || !(await decide(code, userId))) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_request",
					error_description:
						"This code can't be approved or denied. It may have expired, been used already, or been opened by somebody else.",
				});
			}
			return ctx.json({ success: true });
		},
	);

export // Only the static CLI bearer needs a stored expiry that can move on use.
// Keep the provider's device-code validation and atomic redemption unchanged.
const renewableDeviceAuthorization = (
	origin: string,
	database: McpDatabase,
) => {
	const plugin = oauthDeviceAuthorization({
		schema: { deviceCode: { modelName: "mcp_device_code" } },
		verificationUri: `${origin}${DEVICE_PATH}`,
	});
	return {
		...plugin,
		endpoints: {
			...plugin.endpoints,
			deviceApprove: decisionEndpoint(DEVICE_APPROVE_PATH, (code, userId) =>
				code.oauthClientId === null
					? Promise.resolve(false)
					: approveDevice(database, {
							codeId: code.id,
							userId,
							clientId: code.oauthClientId,
							consentId: generateId(),
							scopes: (code.scope ?? "")
								.split(" ")
								.filter((scope) => scope.length > 0),
							resources: code.resources ?? [mcpResource(origin)],
						}),
			),
			deviceDeny: decisionEndpoint(DEVICE_DENY_PATH, (code, userId) =>
				denyDevice(database, { codeId: code.id, userId }),
			),
		},
		init(ctx: Parameters<typeof plugin.init>[0]) {
			plugin.init(ctx);
			const provider = ctx.getPlugin("oauth-provider");
			const extension = provider?.options.extensions?.find(
				(value) => value.grants?.[DEVICE_CODE_GRANT_TYPE],
			);
			const grant = extension?.grants?.[DEVICE_CODE_GRANT_TYPE];
			if (!grant || !extension?.grants)
				throw new Error("OAuth device grant is missing");
			extension.grants[DEVICE_CODE_GRANT_TYPE] = (input) =>
				grant({
					...input,
					provider: {
						...input.provider,
						issueTokens: (params) =>
							getOAuthProviderApi(
								input.ctx,
								{
									...input.opts,
									disableJwtPlugin: true,
									accessTokenExpiresIn: deviceTokenTtl(
										params.resources,
										origin,
									),
								},
								input.grantType,
							).issueTokens(params),
					},
				});
		},
	};
};

const buildMcpAuthOptions = (
	config: McpAuthConfig,
	database: McpDatabase,
	identity: McpIdentity,
) => {
	const oauthOptions = buildOAuthOptions(config.origin);
	return {
		secret: config.secret,
		baseURL: config.origin,
		basePath: AUTH_BASE_PATH,
		trustedOrigins: [config.origin],
		database: database.adapter,
		disabledPaths: ["/token"],
		hooks: { before: signInGate(config.signInEnabled) },
		advanced: {
			cookiePrefix: "remit-mcp",
			// The default, except under NODE_ENV=test, where the library skips it.
			disableOriginCheck: false,
			ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
		},
		rateLimit: {
			enabled: true,
			customRules: { [SIGN_IN_PATH]: { window: 60, max: 5 } },
		},
		session: {
			modelName: "mcp_session",
			storeSessionInDatabase: true,
			expiresIn: DEVICE_TOKEN_TTL_SECONDS,
			updateAge: 24 * 60 * 60,
		},
		verification: { modelName: "mcp_verification" },
		plugins: [
			jwt({
				schema: { jwks: { modelName: "mcp_jwks" } },
				disableSettingJwtHeader: true,
				jwt: { issuer: config.origin, audience: mcpResource(config.origin) },
			}),
			oauthProvider(oauthOptions),
			renewableDeviceAuthorization(config.origin, database),
			remitMcpBridge(
				identity,
				config.origin,
				oauthOptions,
				config.signInEnabled,
			),
		],
	} satisfies BetterAuthOptions;
};

const createBetterAuth = (
	config: McpAuthConfig,
	database: McpDatabase,
	identity: McpIdentity,
) => betterAuth(buildMcpAuthOptions(config, database, identity));

export type McpAuth = ReturnType<typeof createBetterAuth>;

export interface McpAuthServer {
	auth: McpAuth;
	routes: McpAuthRoutes;
}

export const createMcpAuth = (
	config: McpAuthConfig,
	database: McpDatabase,
	identity: McpIdentity,
): McpAuthServer => {
	const auth = createBetterAuth(config, database, identity);
	return { auth, routes: createMcpAuthRoutes(auth, identity) };
};

export interface SignIn {
	email: string;
	password: string;
	oauth_query: string;
}

export type McpBrowserRoutes =
	| {
			kind: "signIn";
			signIn(headers: Headers, body: SignIn): Promise<Response>;
	  }
	| { kind: "host" };

export type McpSessionState = "active" | "absent" | "disabled";

export interface McpAuthRoutes {
	browser: McpBrowserRoutes;
	handle(request: Request): Promise<Response>;
	serverMetadata(request: Request): Promise<Response>;
	sessionOf(headers: Headers): Promise<McpSessionState>;
	operatorOf(headers: Headers): Promise<boolean>;
	isOperator(userId: string): Promise<boolean>;
	consent(
		headers: Headers,
		body: { accept: boolean; oauth_query: string; scope: string },
	): Promise<Response>;
	clientName(headers: Headers, clientId: string): Promise<string | undefined>;
	claimDeviceCode(headers: Headers, userCode: string): Promise<Response>;
	decideDeviceCode(
		headers: Headers,
		userCode: string,
		approve: boolean,
	): Promise<Response>;
	connectedApps(headers: Headers): Promise<Response>;
	revokeClient(headers: Headers, clientId: string): Promise<Response>;
}

const DEVICE_AUTH_PATHS: ReadonlySet<string> = new Set([
	DEVICE_CODE_PATH,
	DEVICE_PATH,
	DEVICE_APPROVE_PATH,
	DEVICE_DENY_PATH,
]);

const jsonHeaders = (headers: Headers): Headers => {
	const json = new Headers(headers);
	json.set("accept", "application/json");
	json.set("content-type", "application/json");
	return json;
};

const postToRouter = (
	auth: McpAuth,
	headers: Headers,
	path: string,
	body:
		| SignIn
		| { accept: boolean; oauth_query: string; scope: string }
		| { userCode: string },
): Promise<Response> =>
	auth.handler(
		new Request(`${auth.options.baseURL}${AUTH_BASE_PATH}${path}`, {
			method: "POST",
			headers: jsonHeaders(headers),
			body: JSON.stringify(body),
		}),
	);

const refusedWith = (error: unknown): undefined => {
	if (isAPIError(error)) return undefined;
	throw error;
};

const refusalResponse = (error: unknown): Response => {
	if (!isAPIError(error)) throw error;
	return Response.json(error.body ?? {}, { status: error.statusCode });
};

const isServedAuthPath = (path: string): boolean =>
	path.startsWith(OAUTH2_PATH_PREFIX) ||
	DEVICE_AUTH_PATHS.has(path) ||
	path === SIGN_IN_PATH ||
	path === CONNECTED_APPS_API_PATH ||
	path === REVOKE_CLIENT_API_PATH ||
	path === JWKS_PATH;

const SUBJECT_SERVED_PATHS: ReadonlySet<string> = new Set([
	...BROWSER_PATHS,
	...DEVICE_AUTH_PATHS,
	"/oauth2/register",
	"/oauth2/token",
	"/oauth2/revoke",
	JWKS_PATH,
]);

const browserRoutesOf = (
	auth: McpAuth,
	browser: McpBrowserAuth,
): McpBrowserRoutes =>
	"signIn" in browser
		? {
				kind: "signIn",
				// Through the router rather than auth.api: only the router applies
				// the sign-in rate limit.
				signIn: (headers, body) =>
					postToRouter(auth, headers, SIGN_IN_PATH, body),
			}
		: { kind: "host" };

const subjectIdOf = async (
	auth: McpAuth,
	browser: McpBrowserAuth,
	headers: Headers,
): Promise<string | undefined> => {
	if ("subjectOf" in browser) return (await browser.subjectOf(headers))?.id;
	return (await auth.api.getSession({ headers }))?.user.id;
};

const withoutDeviceOperatorScope = async (
	request: Request,
	path: string,
): Promise<Request> => {
	if (path !== DEVICE_CODE_PATH || request.method !== "POST") return request;
	const body = new URLSearchParams(await request.text());
	body.set(
		"scope",
		(body.get("scope") ?? "")
			.split(" ")
			.filter((scope) => scope.length > 0 && scope !== MCP_OPERATOR_SCOPE)
			.join(" "),
	);
	return new Request(request.url, {
		method: request.method,
		headers: request.headers,
		body,
	});
};

const createMcpAuthRoutes = (
	auth: McpAuth,
	identity: McpIdentity,
): McpAuthRoutes => ({
	browser: browserRoutesOf(auth, identity.browser),
	handle: async (request) => {
		const { pathname } = new URL(request.url);
		if (!pathname.startsWith(AUTH_BASE_PATH)) {
			return new Response("Not found", { status: 404 });
		}
		const path = pathname.slice(AUTH_BASE_PATH.length);
		if (path === "/oauth2/consent") {
			return new Response("Not found", { status: 404 });
		}
		const served =
			"subjectOf" in identity.browser
				? SUBJECT_SERVED_PATHS.has(path)
				: isServedAuthPath(path);
		if (!served) return new Response("Not found", { status: 404 });
		return auth.handler(await withoutDeviceOperatorScope(request, path));
	},
	serverMetadata: oauthProviderAuthServerMetadata(auth),
	sessionOf: async (headers) => {
		const userId = await subjectIdOf(auth, identity.browser, headers);
		if (userId === undefined) return "absent";
		return (await identity.isDisabled(userId)) ? "disabled" : "active";
	},
	operatorOf: async (headers) => {
		const userId = await subjectIdOf(auth, identity.browser, headers);
		return userId !== undefined && identity.isOperator(userId);
	},
	isOperator: (userId) => identity.isOperator(userId),
	// Through the router rather than auth.api: the authorization it resumes
	// needs a request.
	consent: (headers, body) =>
		postToRouter(auth, headers, "/oauth2/consent", body),
	clientName: async (headers, clientId) => {
		const client = await auth.api
			.getOAuthClientPublic({ query: { client_id: clientId }, headers })
			.catch(refusedWith);
		if (!client) return undefined;
		return client.client_name ?? clientId;
	},
	// Through the router rather than auth.api: only the router applies the limit
	// on code attempts and the origin check.
	claimDeviceCode: (headers, userCode) =>
		auth.handler(
			new Request(
				`${auth.options.baseURL}${AUTH_BASE_PATH}${DEVICE_PATH}?${new URLSearchParams({ user_code: userCode })}`,
				{ headers },
			),
		),
	decideDeviceCode: (headers, userCode, approve) =>
		postToRouter(
			auth,
			headers,
			approve ? DEVICE_APPROVE_PATH : DEVICE_DENY_PATH,
			{ userCode },
		),
	connectedApps: (headers) =>
		auth.api
			.remitMcpConnectedApps({ headers, asResponse: true })
			.catch(refusalResponse),
	revokeClient: (headers, clientId) =>
		auth.api
			.remitMcpRevokeClient({
				body: { client_id: clientId },
				headers: jsonHeaders(headers),
				asResponse: true,
			})
			.catch(refusalResponse),
});

export const createBetterAuthTokenVerifier = (
	auth: McpAuth,
	origin: string,
): TokenVerifier => ({
	async verify(bearer, resource = mcpResource(origin)) {
		const payload = await auth.api
			.remitMcpVerifyAccessToken({ body: { token: bearer, resource } })
			.catch((error: unknown) => {
				if (isAPIError(error)) return error;
				throw error;
			});
		if (isAPIError(payload)) {
			const description = payload.body?.error_description;
			const safeReasons = [
				"The user disconnected this client",
				"The account is disabled",
				"Sign-in is disabled on this server",
				"The access token is for a different resource",
			];
			if (
				typeof description === "string" &&
				safeReasons.includes(description)
			) {
				return { ok: false, description };
			}
			// The provider does not distinguish expired tokens from invalid ones.
			return {
				ok: false,
				description: "The access token is invalid or expired",
			};
		}
		if (typeof payload.sub !== "string" || payload.sub.length === 0) {
			return {
				ok: false,
				description: "The access token has no subject",
			};
		}
		const scopes =
			typeof payload.scope === "string"
				? payload.scope.split(" ").filter((scope) => scope.length > 0)
				: [];
		return { ok: true, principal: { userId: payload.sub, scopes } };
	},
});
