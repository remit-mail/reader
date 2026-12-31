import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	after,
	before,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import { fileURLToPath } from "node:url";
import {
	type AuditRecord,
	type Auth,
	createAuth,
	createPeopleDirectory,
	type IdentityStore,
	openIdentityStore,
	type PeopleAdmin,
} from "@remit/auth-service";
import {
	type ConnectedApps,
	createConnectedApps,
} from "@remit/auth-service/connected-apps";
import { describeScopes } from "@remit/auth-service/scopes";
import {
	createJwtVerifier,
	resolveVerifierConfig,
} from "@remit/auth-service/verifier";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import * as mcpTables from "@remit/drizzle-service/schema-sets/mcp";
import type { SqliteValue } from "@remit/drizzle-service/sqlite";
import {
	migrateSqlite,
	type SqliteHandle,
} from "@remit/drizzle-service/sqlite";
import {
	BodySyncQueueService,
	BodySyncService,
	SyncWarningService,
} from "@remit/mailbox-service";
import {
	openStore,
	type Store,
	seedAccount,
	silentLog,
	spamConfigFor,
} from "@remit/mailbox-service/test-helpers/test-store";
import { APIError } from "better-auth/api";
import { createLocalJWKSet, type JSONWebKeySet } from "jose";
import { createMcpApp } from "../app.js";
import { type DeviceLoginIo, deviceLogin } from "../cli/device-login.js";
import type { McpDeps } from "../deps.js";
import { createLocalApi } from "../local-api-client.js";
import type { McpRequestHandler } from "../server.js";
import { ruleDeps, testApiConfig, testClient } from "../test-rule-deps.js";
import {
	BROWSER_TOKEN_TTL_SECONDS,
	COMMAND_LINE_TOKEN_TTL_SECONDS,
	createBetterAuthTokenVerifier,
	createMcpAuth,
	DEVICE_TOKEN_TTL_SECONDS,
	type McpAuth,
	type McpAuthConfig,
	type McpAuthServer,
	mcpResource,
} from "./authorization-server.js";
import { openMcpAuthDatabase } from "./database.js";
import { mcpDatabase } from "./mcp-database.js";
import { createSqliteMcpAuth } from "./node-auth.js";

const MCP_ORIGIN = "https://mcp.remit.test";
const MAIN_ORIGIN = "https://reader.remit.test";
const RESOURCE = `${MCP_ORIGIN}/mcp`;
const MANAGE_APPS = `href="${MAIN_ORIGIN}/settings/connected-apps"`;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const EMAIL = "owner@remit.test";
const PASSWORD = "correct horse battery staple";
const PEER = "203.0.113.7";

const MIGRATIONS = new URL(
	"../../../../deploy/vps/migrations-sqlite/",
	import.meta.url,
);

let dir: string;
let store: Store;
let filename: string;
let database: SqliteHandle;
let deps: McpDeps;
let mainAuth: Auth;
let mainStore: IdentityStore;
let auth: McpAuth;
let handler: McpRequestHandler;

// Caddy overwrites X-Remit-Client-IP with the connection's address on every
// request, so a request here arrives with the header Caddy set.
const app = (request: Request, clientIp: string): Promise<Response> => {
	const headers = new Headers(request.headers);
	headers.set("x-remit-client-ip", clientIp);
	return handler(new Request(request, { headers }));
};
let mainSessionToken: string;
let mainCookie: string;
let ownerId: string;
let mainJwt: string;
let connectedAccessToken: string;
let connectedApps: ConnectedApps;

const sharedRows = (): unknown[] => {
	return [
		...database.sqlite.prepare("SELECT * FROM auth_user ORDER BY id").all(),
		...database.sqlite.prepare("SELECT * FROM auth_account ORDER BY id").all(),
	];
};

const MCP_CONFIG: McpAuthConfig = {
	origin: MCP_ORIGIN,
	secret: "mcp-instance-secret-0123456789abcdef",
	signInEnabled: true,
};

const sqliteAuthOn = (origin: string): McpAuthServer =>
	createSqliteMcpAuth({ ...MCP_CONFIG, origin }, database.db, {
		url: MAIN_ORIGIN,
		auth: mainAuth,
	});

const buildApp = (
	server: McpAuthServer = sqliteAuthOn(MCP_ORIGIN),
	origin = MCP_ORIGIN,
): { auth: McpAuth; handler: McpRequestHandler } => ({
	auth: server.auth,
	handler: createMcpApp({
		origin,
		appUrl: MAIN_ORIGIN,
		authRoutes: server.routes,
		verifier: createBetterAuthTokenVerifier(server.auth),
		deps,
		serveApi: createLocalApi(testApiConfig(MAIN_ORIGIN), deps.client, () =>
			assert.fail("no test here saves an event"),
		),
	}),
});

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "mcp-auth-"));
	filename = join(dir, "app.db");
	database = openMcpAuthDatabase(filename);
	connectedApps = createConnectedApps(database.db);
	for (const set of ["app", "mcp"]) {
		migrateSqlite(database, {
			migrationsFolder: fileURLToPath(new URL(set, MIGRATIONS)),
			migrationsTable: `__drizzle_migrations_${set}`,
		});
	}

	mainStore = await openIdentityStore(filename);
	mainAuth = await createAuth(
		{
			connectionString: filename,
			secret: "main-instance-secret-0123456789abcdef",
			baseURL: MAIN_ORIGIN,
			selfSignUpEnabled: true,
			signInEnabled: true,
		},
		mainStore,
	);
	const signUp = await mainAuth.api.signUpEmail({
		body: { email: EMAIL, password: PASSWORD, name: "Owner" },
		asResponse: true,
	});
	assert.equal(signUp.status, 200);
	const signedUp = (await signUp.json()) as {
		token: string;
		user: { id: string };
	};
	mainSessionToken = signedUp.token;
	ownerId = signedUp.user.id;
	mainCookie = cookiesOf(signUp);
	const minted = await mainAuth.handler(
		new Request(`${MAIN_ORIGIN}/api/auth/token`, {
			headers: { cookie: mainCookie },
		}),
	);
	assert.equal(minted.status, 200);
	mainJwt = ((await minted.json()) as { token: string }).token;

	store = await openStore();
	const storage = store.storage();
	const queue = recordingQueue();
	const client = testClient(
		store,
		queue,
		storage,
		new BodySyncService(
			store.message,
			storage,
			store.threadMessage,
			store.address,
			store.mailboxSpecialUse,
			store.envelope,
			new SyncWarningService(store.syncWarning),
			spamConfigFor(store),
			Number.POSITIVE_INFINITY,
			silentLog,
		),
		new BodySyncQueueService({ queue }),
	);
	deps = {
		apiConfig: undefined as never,
		logger: silentLog,
		...ruleDeps(client),
	};
	({ auth, handler } = buildApp());
});

after(async () => {
	database.close();
	await store.close();
	rmSync(dir, { recursive: true, force: true });
});

// The address every helper calls from. A group that would spend another's
// per-address budget for client registration or token exchange moves it.
let callerAddress = PEER;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
	app(new Request(`${MCP_ORIGIN}${path}`, init), callerAddress);

const form = (
	path: string,
	fields: Record<string, string>,
	cookie = "",
): Promise<Response> =>
	call(path, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			origin: MCP_ORIGIN,
			cookie,
		},
		body: new URLSearchParams(fields),
	});

const cookiesOf = (response: Response): string =>
	response.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");

const signInCookie = async (): Promise<string> => {
	const signedIn = await call("/auth/mcp/sign-in", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			origin: MCP_ORIGIN,
		},
		body: JSON.stringify({
			email: EMAIL,
			password: PASSWORD,
			oauth_query: "",
		}),
	});
	assert.equal(signedIn.status, 200, await signedIn.clone().text());
	return cookiesOf(signedIn);
};

const locationOf = (response: Response): URL => {
	assert.equal(
		response.status,
		302,
		`expected a redirect, got ${response.status}`,
	);
	const location = response.headers.get("location");
	assert.ok(location, "redirect without a location");
	return new URL(location, MCP_ORIGIN);
};

const register = async (
	redirectUris: string[],
	send = call,
): Promise<Response> =>
	send("/auth/oauth2/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Claude",
			redirect_uris: redirectUris,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		}),
	});

const registerClient = async (send = call): Promise<string> => {
	const response = await register([CALLBACK], send);
	assert.equal(response.status, 201, await response.clone().text());
	const { client_id } = (await response.json()) as { client_id: string };
	return client_id;
};

const pkce = (): { verifier: string; challenge: string } => {
	const verifier = randomBytes(32).toString("base64url");
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
	};
};

const authorizeUrl = (
	clientId: string,
	challenge: string,
	{ redirectUri = CALLBACK, withResource = true } = {},
): string =>
	`/auth/oauth2/authorize?${new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		scope: "mail:read offline_access",
		state: "state-123",
		code_challenge: challenge,
		code_challenge_method: "S256",
		...(withResource ? { resource: RESOURCE } : {}),
	})}`;

const authorize = async (
	clientId: string,
	challenge: string,
	withResource = true,
): Promise<{ code: string; cookie: string }> => {
	const toLogin = locationOf(
		await call(authorizeUrl(clientId, challenge, { withResource })),
	);
	assert.equal(`${toLogin.origin}${toLogin.pathname}`, `${MCP_ORIGIN}/login`);
	assert.equal((await call(`/login${toLogin.search}`)).status, 200);

	const signedIn = await form("/login", {
		email: EMAIL,
		password: PASSWORD,
		oauth_query: toLogin.search.slice(1),
	});
	const cookie = cookiesOf(signedIn);
	const afterSignIn = locationOf(signedIn);
	const callback =
		afterSignIn.pathname === "/consent"
			? await consent(afterSignIn, cookie)
			: afterSignIn;
	assert.equal(`${callback.origin}${callback.pathname}`, CALLBACK);
	assert.equal(callback.searchParams.get("state"), "state-123");
	const code = callback.searchParams.get("code");
	assert.ok(code, "the callback carries no code");
	return { code, cookie };
};

const consent = async (toConsent: URL, cookie: string): Promise<URL> => {
	const consentPage = await call(`/consent${toConsent.search}`, {
		headers: { cookie },
	});
	assert.equal(consentPage.status, 200);
	const html = await consentPage.text();
	assert.match(html, /Claude/);
	assert.match(html, /Read your mail, drafts and outbox/);
	assert.ok(html.includes(MANAGE_APPS));

	return locationOf(
		await form(
			"/consent",
			{ accept: "true", oauth_query: toConsent.search.slice(1) },
			cookie,
		),
	);
};

const authorizeSignedIn = async (
	clientId: string,
	challenge: string,
	cookie: string,
): Promise<string> => {
	const next = locationOf(
		await call(authorizeUrl(clientId, challenge), { headers: { cookie } }),
	);
	const callback =
		next.pathname === "/consent" ? await consent(next, cookie) : next;
	assert.equal(`${callback.origin}${callback.pathname}`, CALLBACK);
	const code = callback.searchParams.get("code");
	assert.ok(code, "the callback carries no code");
	return code;
};

type TokenResponse = {
	access_token?: string;
	refresh_token?: string;
	error?: string;
};

const token = async (
	fields: Record<string, string>,
	withResource = true,
): Promise<{ status: number; body: TokenResponse }> => {
	const response = await call("/auth/oauth2/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			...(withResource ? { resource: RESOURCE } : {}),
			...fields,
		}),
	});
	return {
		status: response.status,
		body: (await response.json()) as TokenResponse,
	};
};

const exchange = (
	clientId: string,
	code: string,
	verifier: string,
	withResource = true,
) =>
	token(
		{
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			redirect_uri: CALLBACK,
			code_verifier: verifier,
		},
		withResource,
	);

type AccessClaims = {
	aud: string | string[];
	azp: string;
	scope: string;
	iat: number;
	exp: number;
};

const claimsOf = async (accessToken: string): Promise<AccessClaims> =>
	auth.api.remitMcpVerifyAccessToken({
		body: { token: accessToken, resource: RESOURCE },
	}) as unknown as Promise<AccessClaims>;

const mcpCall = (
	bearer: string | undefined,
	method: string,
	params?: unknown,
): Promise<Response> =>
	call("/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});

const listTools = (bearer: string | undefined): Promise<Response> =>
	mcpCall(bearer, "tools/list");

describe("the MCP authorization server", () => {
	let clientId: string;
	let accessToken: string;
	let refreshToken: string;
	let mcpSessionCookie: string;

	it("publishes the authorization server metadata at the MCP origin", async () => {
		const response = await call("/.well-known/oauth-authorization-server");
		assert.equal(response.status, 200);
		const metadata = (await response.json()) as Record<string, unknown>;
		assert.equal(metadata.issuer, MCP_ORIGIN);
		assert.equal(
			metadata.registration_endpoint,
			`${MCP_ORIGIN}/auth/oauth2/register`,
		);
		assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
	});

	it("publishes the protected resource metadata for /mcp", async () => {
		const response = await call("/.well-known/oauth-protected-resource/mcp");
		assert.deepEqual(await response.json(), {
			resource: RESOURCE,
			authorization_servers: [MCP_ORIGIN],
			scopes_supported: [
				"mail:read",
				"mail:rules",
				"mail:actions",
				"mail:send",
				"account",
				"calendar",
				"operator",
			],
			bearer_methods_supported: ["header"],
		});
	});

	it("answers /mcp without a token with a 401 naming the resource metadata", async () => {
		const response = await listTools(undefined);
		assert.equal(response.status, 401);
		assert.match(
			response.headers.get("www-authenticate") ?? "",
			/^Bearer resource_metadata="https:\/\/mcp\.remit\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
		);
	});

	it("registers, authorizes with PKCE, issues a token and serves tools/list", async () => {
		const shared = sharedRows();
		clientId = await registerClient();
		const { verifier, challenge } = pkce();
		const { code, cookie } = await authorize(clientId, challenge);
		mcpSessionCookie = cookie;
		const { status, body } = await exchange(clientId, code, verifier);
		assert.equal(status, 200, JSON.stringify(body));
		assert.ok(body.access_token && body.refresh_token);
		accessToken = body.access_token;
		const claims = await claimsOf(accessToken);
		assert.equal(claims.exp - claims.iat, BROWSER_TOKEN_TTL_SECONDS);
		refreshToken = body.refresh_token;

		const response = await listTools(accessToken);
		assert.equal(response.status, 200);
		const rpc = (await response.json()) as {
			result: { tools: { name: string }[] };
		};
		assert.deepEqual(rpc.result.tools.map((tool) => tool.name).sort(), [
			"classifier_stats",
			"get_attachment",
			"get_export",
			"get_message",
			"get_outbox_message",
			"get_raw_message",
			"get_thread",
			"list_labels",
			"list_mailboxes",
			"list_outbox_messages",
			"list_quarantine",
			"list_threads",
			"list_vip_suggestions",
			"preview_organize",
			"search_addresses",
			"search_threads",
		]);

		const send = (await (
			await mcpCall(accessToken, "tools/call", {
				name: "send_outbox_message",
				arguments: { outboxMessageId: "any-draft" },
			})
		).json()) as {
			result: { isError?: boolean; content: { text: string }[] };
		};
		assert.equal(send.result.isError, true);
		assert.match(
			send.result.content[0].text,
			/tool send_outbox_message not found/i,
		);
		assert.deepEqual(sharedRows(), shared);
	});

	it("keeps the provider refusal for an expired token without echoing it", async (t) => {
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + (BROWSER_TOKEN_TTL_SECONDS + 1) * 1000,
		});
		try {
			const response = await listTools(accessToken);
			assert.equal(response.status, 401);
			assert.deepEqual(await response.json(), {
				error: "invalid_token",
				error_description: "The access token is invalid or expired",
				resource: RESOURCE,
			});
			assert.match(
				response.headers.get("www-authenticate") ?? "",
				/error_description="The access token is invalid or expired"/,
			);
		} finally {
			t.mock.timers.reset();
		}
	});

	it("never forwards unknown token verification error text", async (t) => {
		const description = "Rejected credential: rejected-secret-token";
		t.mock.method(auth.api, "remitMcpVerifyAccessToken", async () => {
			throw new APIError("UNAUTHORIZED", {
				error: "invalid_token",
				error_description: description,
			});
		});
		try {
			const unknown = await listTools("rejected-secret-token");
			assert.equal(unknown.status, 401);
			assert.ok(!(await unknown.text()).includes("rejected-secret-token"));
			assert.ok(
				!unknown.headers
					.get("www-authenticate")
					?.includes("rejected-secret-token"),
			);
		} finally {
			t.mock.restoreAll();
		}
	});

	it("completes a login left open past ten minutes through a fresh authorize", async (t) => {
		const previousAddress = callerAddress;
		callerAddress = "203.0.113.61";
		t.after(() => {
			callerAddress = previousAddress;
		});
		const id = await registerClient();
		const login = locationOf(await call(authorizeUrl(id, pkce().challenge)));
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60 * 1000 });
		const signedIn = await form("/login", {
			email: EMAIL,
			password: PASSWORD,
			oauth_query: login.search.slice(1),
		});
		const restart = locationOf(signedIn);
		assert.equal(restart.pathname, "/auth/oauth2/authorize");
		assert.equal(restart.searchParams.has("sig"), false);
		const cookie = cookiesOf(signedIn);
		const next = locationOf(
			await call(restart.pathname + restart.search, { headers: { cookie } }),
		);
		const callback = await consent(next, cookie);
		assert.equal(callback.origin + callback.pathname, CALLBACK);
	});

	it("restarts stale consent without accepting an unsigned decision", async (t) => {
		const previousAddress = callerAddress;
		callerAddress = "203.0.113.62";
		t.after(() => {
			callerAddress = previousAddress;
		});
		const id = await registerClient();
		const next = locationOf(
			await call(authorizeUrl(id, pkce().challenge), {
				headers: { cookie: mcpSessionCookie },
			}),
		);
		assert.equal(next.pathname, "/consent");
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60 * 1000 });
		const restart = locationOf(
			await form(
				"/consent",
				{ accept: "true", oauth_query: next.search.slice(1) },
				mcpSessionCookie,
			),
		);
		assert.equal(restart.pathname, "/auth/oauth2/authorize");
		const fresh = locationOf(
			await call(restart.pathname + restart.search, {
				headers: { cookie: mcpSessionCookie },
			}),
		);
		assert.equal(fresh.pathname, "/consent");
		const callback = await consent(fresh, mcpSessionCookie);
		assert.equal(callback.origin + callback.pathname, CALLBACK);
	});

	it("rejects forged and unsigned unexpired continuations", async () => {
		for (const raw of [
			`client_id=forged&exp=${Date.now() / 1000 + 600}`,
			`client_id=forged&sig=forged&exp=${Date.now() / 1000 + 600}`,
		]) {
			const response = await auth.handler(
				new Request(`${MCP_ORIGIN}/auth/oauth2/consent`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: MCP_ORIGIN,
						cookie: mcpSessionCookie,
					},
					body: JSON.stringify({ accept: true, oauth_query: raw }),
				}),
			);
			assert.equal(response.status, 400);
			assert.match(await response.text(), /invalid_signature/);
		}
	});

	it("reuses unchanged consent even with prompt=consent, but asks for wider scopes", async () => {
		const query = authorizeUrl(clientId, pkce().challenge);
		for (const scope of ["mail:read offline_access", "mail:read"]) {
			const url = new URL(`${query}&prompt=consent`, MCP_ORIGIN);
			url.searchParams.set("scope", scope);
			const same = locationOf(
				await call(url.pathname + url.search, {
					headers: { cookie: mcpSessionCookie },
				}),
			);
			assert.equal(same.origin + same.pathname, CALLBACK, scope);
			assert.equal(same.searchParams.get("error"), null);
			assert.ok(same.searchParams.get("code"));
		}
		const wider = new URL(query, MCP_ORIGIN);
		wider.searchParams.set("scope", "mail:read mail:send offline_access");
		const next = locationOf(
			await call(wider.pathname + wider.search, {
				headers: { cookie: mcpSessionCookie },
			}),
		);
		assert.equal(next.pathname, "/consent");
		assert.equal(next.searchParams.get("scope")?.includes("operator"), false);
	});

	it("asks once when a client wants more than anybody here can give", async () => {
		// What Claude Code sends: every permission that the metadata lists.
		const metadata = await call("/.well-known/oauth-protected-resource/mcp");
		const { scopes_supported } = (await metadata.json()) as {
			scopes_supported: string[];
		};
		assert.ok(scopes_supported.includes("operator"));
		const url = new URL(
			`${authorizeUrl(await registerClient(), pkce().challenge)}&prompt=consent`,
			MCP_ORIGIN,
		);
		url.searchParams.set("scope", scopes_supported.join(" "));
		const open = async (cookie: string) =>
			locationOf(
				await call(url.pathname + url.search, { headers: { cookie } }),
			);
		const first = await open(mcpSessionCookie);
		assert.equal(first.pathname, "/consent");
		await consent(first, mcpSessionCookie);

		const second = await open(mcpSessionCookie);
		assert.equal(second.origin + second.pathname, CALLBACK);
		assert.ok(second.searchParams.get("code"));

		// A browser that has to sign in first isn't asked either.
		const toLogin = await open("");
		assert.equal(toLogin.pathname, "/login");
		const third = locationOf(
			await form("/login", {
				email: EMAIL,
				password: PASSWORD,
				oauth_query: toLogin.search.slice(1),
			}),
		);
		assert.equal(third.origin + third.pathname, CALLBACK);
		assert.ok(third.searchParams.get("code"));
	});

	it("renews the refresh token and its session on use, and refuses the spent one", async (t) => {
		const before = database.sqlite
			.prepare(
				"SELECT max(expires_at) AS expiry FROM mcp_oauth_refresh_token WHERE client_id = ?",
			)
			.get(clientId) as { expiry: number };
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + 31 * 24 * 60 * 60 * 1000,
		});
		const rotated = await token({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: refreshToken,
		});
		assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
		assert.ok(rotated.body.access_token);
		assert.ok(rotated.body.refresh_token);
		assert.notEqual(rotated.body.refresh_token, refreshToken);
		const after = database.sqlite
			.prepare(
				"SELECT max(expires_at) AS expiry FROM mcp_oauth_refresh_token WHERE client_id = ?",
			)
			.get(clientId) as { expiry: number };
		assert.ok(after.expiry > before.expiry + 30 * 24 * 60 * 60 * 1000);

		assert.equal((await listTools(rotated.body.access_token)).status, 200);

		const replayed = await token({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: refreshToken,
		});
		assert.equal(replayed.status, 400);
		assert.equal(replayed.body.access_token, undefined);
	});

	it("refuses an MCP token on the main API", async () => {
		const jwks = (await (
			await mainAuth.handler(new Request(`${MAIN_ORIGIN}/api/auth/jwks`))
		).json()) as JSONWebKeySet;
		const mainVerifier = createJwtVerifier(
			resolveVerifierConfig(MAIN_ORIGIN),
			createLocalJWKSet(jwks),
		);
		assert.equal((await mainVerifier(mainJwt)).sub.length > 0, true);
		await assert.rejects(mainVerifier(accessToken));
	});

	it("refuses a main session token and a main JWT on /mcp", async () => {
		for (const bearer of [mainSessionToken, mainJwt]) {
			const response = await listTools(bearer);
			assert.equal(response.status, 401);
			assert.match(
				response.headers.get("www-authenticate") ?? "",
				/error="invalid_token"/,
			);
		}
	});

	it("refuses a code exchanged with the wrong PKCE verifier", async () => {
		const { challenge } = pkce();
		const { code } = await authorize(clientId, challenge);
		const { status, body } = await exchange(clientId, code, pkce().verifier);
		assert.equal(status, 400);
		assert.equal(body.error, "invalid_grant");
		assert.equal(body.access_token, undefined);
	});

	it("refuses a redirect the client never registered", async () => {
		const { challenge } = pkce();
		const response = await call(
			authorizeUrl(clientId, challenge, {
				redirectUri: "https://claude.ai/api/mcp/other_callback",
			}),
		);
		const location = response.headers.get("location") ?? "";
		assert.ok(
			!location.startsWith("https://claude.ai/"),
			`redirected to ${location}`,
		);
		assert.ok(
			response.status >= 400 || location.includes("error="),
			`authorize answered ${response.status} ${location}`,
		);
	});

	it("registers https and private-use redirects of clients other than Claude", async (t) => {
		const previousAddress = callerAddress;
		callerAddress = "203.0.113.63";
		t.after(() => {
			callerAddress = previousAddress;
		});
		for (const uri of [
			"https://callback.mistral.ai/v1/integrations_auth/oauth2_callback",
			"cursor://anysphere.cursor-mcp/oauth/callback",
		]) {
			const response = await register([uri]);
			assert.equal(response.status, 201, await response.clone().text());
		}
	});

	it("refuses to register an unsafe redirect", async (t) => {
		const previousAddress = callerAddress;
		callerAddress = "203.0.113.64";
		t.after(() => {
			callerAddress = previousAddress;
		});
		for (const uri of [
			"http://mail.example/callback",
			"https://mail.example/callback#fragment",
			"https://user:secret@mail.example/callback",
			"javascript://mail.example/callback",
			"file:///etc/callback",
		]) {
			const response = await register([uri]);
			assert.equal(response.status, 400, uri);
			assert.equal(
				((await response.json()) as { error: string }).error,
				"invalid_redirect_uri",
				uri,
			);
		}
	});

	it("registers a loopback redirect", async () => {
		const response = await register(["http://127.0.0.1:33418/callback"]);
		assert.equal(response.status, 201, await response.clone().text());
	});

	it("refuses a wrong password", async () => {
		const { challenge } = pkce();
		const toLogin = locationOf(await call(authorizeUrl(clientId, challenge)));
		const response = await form("/login", {
			email: EMAIL,
			password: "wrong password",
			oauth_query: toLogin.search.slice(1),
		});
		assert.equal(response.status, 401);
		assert.equal(response.headers.getSetCookie().length, 0);
	});

	it("binds a token requested without resource to the MCP endpoint", async () => {
		const { verifier, challenge } = pkce();
		const { code } = await authorize(clientId, challenge, false);
		const { status, body } = await exchange(clientId, code, verifier, false);
		assert.equal(status, 200, JSON.stringify(body));
		assert.ok(body.access_token);
		const claims = await claimsOf(body.access_token);
		assert.ok([claims.aud].flat().includes(RESOURCE));
		assert.equal((await listTools(body.access_token)).status, 200);
	});

	it("never writes the shared user and account rows", async () => {
		const shared = sharedRows();
		for (const [path, fields] of [
			["/auth/update-user", { name: "Changed" }],
			[
				"/auth/change-password",
				{ currentPassword: PASSWORD, newPassword: "a brand new password" },
			],
		] as const) {
			const response = await call(path, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: MCP_ORIGIN,
					cookie: mcpSessionCookie,
				},
				body: JSON.stringify(fields),
			});
			assert.equal(response.status, 404, path);
		}
		await assert.rejects(
			auth.api.updateUser({
				body: { name: "Changed" },
				headers: new Headers({ cookie: mcpSessionCookie }),
			}),
			/never writes the shared auth_user or auth_account/,
		);
		assert.deepEqual(sharedRows(), shared);
	});

	it("keys the sign-in limit on the client address Caddy sets", async () => {
		const { challenge } = pkce();
		const toLogin = locationOf(await call(authorizeUrl(clientId, challenge)));
		const attempt = (clientIp: string) =>
			app(
				new Request(`${MCP_ORIGIN}/login`, {
					method: "POST",
					headers: {
						"content-type": "application/x-www-form-urlencoded",
						origin: MCP_ORIGIN,
					},
					body: new URLSearchParams({
						email: EMAIL,
						password: "wrong password",
						oauth_query: toLogin.search.slice(1),
					}),
				}),
				clientIp,
			);
		const statuses: number[] = [];
		for (let i = 0; i < 6; i += 1) {
			statuses.push((await attempt("203.0.113.99")).status);
		}
		assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
		assert.equal((await attempt("203.0.113.100")).status, 401);
	});

	it("sends a signed-out visitor of the device page to sign in", async () => {
		const page = "/device?user_code=ABCD-EFGH";
		const toLogin = locationOf(await call(page));
		assert.equal(toLogin.pathname, "/login");
		assert.equal(toLogin.searchParams.get("return_to"), page);
	});

	it("asks for a sign-in on an address of its own, also with a session of the app", async () => {
		const toLogin = locationOf(
			await call("/device?user_code=ABCD-EFGH", {
				headers: { cookie: mainCookie },
			}),
		);
		assert.equal(toLogin.pathname, "/login");
	});

	it("disconnecting an app kills its access and refresh tokens and spares the others", async () => {
		const mint = async (id: string) => {
			const { verifier, challenge } = pkce();
			const code = await authorizeSignedIn(id, challenge, mcpSessionCookie);
			const { status, body } = await exchange(id, code, verifier);
			assert.equal(status, 200, JSON.stringify(body));
			assert.ok(body.access_token && body.refresh_token);
			return { access: body.access_token, refresh: body.refresh_token };
		};
		const otherClientId = await registerClient();
		const revoked = await mint(clientId);
		const spared = await mint(otherClientId);
		connectedAccessToken = spared.access;
		assert.equal((await listTools(revoked.access)).status, 200);
		assert.equal((await listTools(spared.access)).status, 200);

		await connectedApps.disconnect(ownerId, clientId);
		const left = (await connectedApps.list(ownerId)).map((app) => app.clientId);
		assert.ok(!left.includes(clientId));
		assert.ok(left.includes(otherClientId));

		const refused = await listTools(revoked.access);
		assert.equal(refused.status, 401);
		assert.deepEqual(await refused.clone().json(), {
			error: "invalid_token",
			error_description: "The user disconnected this client",
			resource: RESOURCE,
		});
		assert.match(
			refused.headers.get("www-authenticate") ?? "",
			/error_description="The user disconnected this client"/,
		);
		assert.match(
			refused.headers.get("www-authenticate") ?? "",
			/error="invalid_token"/,
		);
		const refreshed = await token({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: revoked.refresh,
		});
		assert.notEqual(refreshed.status, 200);
		assert.equal(refreshed.body.access_token, undefined);

		assert.equal((await listTools(spared.access)).status, 200);
	});
});

describe("a host that authenticates the browser itself", () => {
	const SUBJECT_HEADER = "x-test-subject";
	const hosted = (disabled = false, operator = false) => {
		const audits: AuditRecord[] = [];
		const server = createMcpAuth(
			MCP_CONFIG,
			mcpDatabase(database.db, {
				user: mcpTables.mcp_user,
				account: mcpTables.mcp_account,
			}),
			{
				isDisabled: async () => disabled,
				isOperator: async () => operator,
				audit: async (record) => {
					audits.push(record);
				},
				browser: {
					subjectOf: async (headers) => {
						const id = headers.get(SUBJECT_HEADER);
						return id ? { id } : undefined;
					},
				},
			},
		);
		return { server, audits, handle: buildApp(server).handler };
	};
	const asSubject = (id: string) => new Headers({ [SUBJECT_HEADER]: id });

	const openDevice = (
		handle: McpRequestHandler,
		headers: Headers,
		userCode: string,
	): Promise<Response> =>
		handle(
			new Request(`${MCP_ORIGIN}/device?user_code=${userCode}`, { headers }),
		);
	const postDecision = (
		handle: McpRequestHandler,
		headers: Headers,
		userCode: string,
		action: "approve" | "deny",
	): Promise<Response> =>
		handle(
			new Request(`${MCP_ORIGIN}/device`, {
				method: "POST",
				headers,
				body: new URLSearchParams({ user_code: userCode, action }),
			}),
		);
	const rawDecision = (
		handle: McpRequestHandler,
		person: Headers,
		userCode: string,
		action: "approve" | "deny",
	): Promise<Response> => {
		const headers = new Headers(person);
		headers.set("content-type", "application/json");
		return handle(
			new Request(`${MCP_ORIGIN}/auth/device/${action}`, {
				method: "POST",
				headers,
				body: JSON.stringify({ userCode }),
			}),
		);
	};
	const approveDevice = (
		handle: McpRequestHandler,
		person: Headers,
		userCode: string,
	): Promise<Response> => {
		const headers = new Headers(person);
		headers.set("origin", MCP_ORIGIN);
		return postDecision(handle, headers, userCode, "approve");
	};
	const pairDevice = async (
		{ handle, server }: ReturnType<typeof hosted>,
		onCode: (userCode: string) => Promise<void>,
	): Promise<string> => {
		let userCode = "";
		const result = await deviceLogin(MCP_ORIGIN, {
			fetch: (input, init) => handle(new Request(input, init)),
			print: (line) => {
				userCode = /enter the code (\S+)$/.exec(line)?.[1] ?? userCode;
			},
			sleep: () => onCode(userCode),
		});
		assert.ok(result.ok, JSON.stringify(result));
		const verified = await createBetterAuthTokenVerifier(server.auth).verify(
			result.accessToken,
			mcpResource(MCP_ORIGIN),
		);
		assert.ok(verified.ok, JSON.stringify(verified));
		return verified.principal.userId;
	};

	it("approves a device code as the person the host names, not as the session in the browser", async () => {
		const host = hosted();
		const { handle } = host;
		const person = asSubject("host-user");
		person.set("cookie", await signInCookie());
		const pairedAs = await pairDevice(host, async (userCode) => {
			assert.equal((await openDevice(handle, person, userCode)).status, 200);
			const approved = await approveDevice(handle, person, userCode);
			assert.equal(approved.status, 200, await approved.clone().text());
		});
		assert.equal(pairedAs, "host-user");
	});

	it("refuses a decision sent from another origin before it writes anything", async () => {
		const host = hosted();
		const person = asSubject("host-user");
		await pairDevice(host, async (userCode) => {
			await openDevice(host.handle, person, userCode);
			for (const [name, headers] of [
				["host-user", { origin: "https://evil.example" }],
				["never-seen", { origin: "https://evil.example" }],
				["host-user", { origin: "null", "sec-fetch-site": "cross-site" }],
				["host-user", { referer: "https://evil.example/" }],
			] as const) {
				const foreign = new Headers({ [SUBJECT_HEADER]: name, ...headers });
				for (const response of [
					await postDecision(host.handle, foreign, userCode, "approve"),
					await postDecision(host.handle, foreign, userCode, "deny"),
					await rawDecision(host.handle, foreign, userCode, "approve"),
					await rawDecision(host.handle, foreign, userCode, "deny"),
				])
					assert.equal(response.status, 403);
			}
			assert.equal(
				database.sqlite
					.prepare("SELECT id FROM mcp_user WHERE id = 'never-seen'")
					.get(),
				undefined,
			);
			const approved = await approveDevice(host.handle, person, userCode);
			assert.equal(approved.status, 200, await approved.clone().text());
		});
	});

	it("answers a decision alike for a code nobody opened, somebody else's and none", async () => {
		const host = hosted();
		const person = asSubject("host-user");
		const other = asSubject("host-user-b");
		other.set("origin", MCP_ORIGIN);
		await pairDevice(host, async (userCode) => {
			const answers = new Set<string>();
			const ask = async (code: string) => {
				for (const action of ["approve", "deny"] as const) {
					const response = await rawDecision(host.handle, other, code, action);
					assert.equal(response.status, 400);
					answers.add(`${response.status} ${await response.text()}`);
				}
			};
			await ask("WRONGCODE");
			await ask(userCode);
			await openDevice(host.handle, person, userCode);
			await ask(userCode);
			assert.equal(answers.size, 1, [...answers].join("\n"));
			const approved = await approveDevice(host.handle, person, userCode);
			assert.equal(approved.status, 200, await approved.clone().text());
		});
	});

	it("limits the codes one address may try on the device page", async () => {
		const { handle } = hosted();
		const person = asSubject("host-user");
		person.set("x-remit-client-ip", "203.0.113.98");
		const statuses: number[] = [];
		for (let i = 0; i < 6; i += 1) {
			statuses.push((await openDevice(handle, person, "WRONGCODE")).status);
		}
		assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
	});

	it("lets only the person who opened a device code approve it", async () => {
		const host = hosted();
		const { handle, server } = host;
		const pairedAs = await pairDevice(host, async (userCode) => {
			const person = asSubject("host-user");
			const other = asSubject("host-user-b");
			const nobody = new Headers();
			await openDevice(handle, person, userCode);
			assert.equal((await approveDevice(handle, other, userCode)).status, 400);
			for (const decided of [
				await approveDevice(handle, nobody, userCode),
				await server.routes.decideDeviceCode(nobody, userCode, true),
			])
				assert.equal(decided.status, 401);
			const approved = await approveDevice(handle, person, userCode);
			assert.equal(approved.status, 200, await approved.clone().text());
		});
		assert.equal(pairedAs, "host-user");
	});

	it("serves no sign-in page", async () => {
		const response = await hosted().handle(new Request(`${MCP_ORIGIN}/login`));
		assert.equal(response.status, 404);
	});

	it("does not expose the provider consent endpoint", async () => {
		const response = await hosted().handle(
			new Request(`${MCP_ORIGIN}/auth/mcp/oauth2/consent`, {
				method: "POST",
				headers: asSubject("host-user"),
			}),
		);
		assert.equal(response.status, 404);
	});

	it("provisions the subject the host names and opens its session", async () => {
		const { handle } = hosted();
		const opened = await openDevice(
			handle,
			asSubject("host-user-new"),
			"WRONGCODE",
		);
		assert.equal(opened.status, 400);
		const row = database.sqlite
			.prepare("SELECT email FROM mcp_user WHERE id = ?")
			.get("host-user-new");
		assert.deepEqual(row, { email: "host-user-new@subject.invalid" });
		const anonymous = await handle(new Request(`${MCP_ORIGIN}/device`));
		assert.equal(anonymous.status, 401);
	});

	it("offers operator access only when requested by an operator", async () => {
		const hostedClientId = await registerClient();
		const query = new URLSearchParams({
			client_id: hostedClientId,
			scope: "mail:read operator",
		});
		const page = (operator: boolean) =>
			hosted(false, operator).handle(
				new Request(`${MCP_ORIGIN}/consent?${query}`, {
					headers: asSubject("host-user"),
				}),
			);
		assert.match(await (await page(true)).text(), /Grant operator access/);
		assert.doesNotMatch(
			await (await page(false)).text(),
			/Grant operator access/,
		);
		query.set("scope", "mail:read");
		assert.doesNotMatch(
			await (await page(true)).text(),
			/Grant operator access/,
		);
	});

	it("gives operator access only after a tick, and asks an operator once", async () => {
		const { handle, server } = hosted(false, true);
		const headers = asSubject("host-operator");
		headers.set("origin", MCP_ORIGIN);
		headers.set("x-remit-client-ip", "203.0.113.97");
		const send = (path: string, fields?: Record<string, string>) =>
			handle(
				new Request(`${MCP_ORIGIN}${path}`, {
					headers,
					...(fields
						? { method: "POST", body: new URLSearchParams(fields) }
						: {}),
				}),
			);
		const connect = async (client: string, scope: string) => {
			const { verifier, challenge } = pkce();
			const url = new URL(authorizeUrl(client, challenge), MCP_ORIGIN);
			url.searchParams.set("scope", scope);
			url.searchParams.set("prompt", "consent");
			return {
				verifier,
				next: locationOf(await send(url.pathname + url.search)),
			};
		};
		const scopeOf = async (client: string, callback: URL, verifier: string) => {
			assert.equal(callback.origin + callback.pathname, CALLBACK);
			const code = callback.searchParams.get("code") ?? "";
			const exchanged = await send("/auth/oauth2/token", {
				grant_type: "authorization_code",
				client_id: client,
				code,
				redirect_uri: CALLBACK,
				code_verifier: verifier,
			});
			const { access_token = "" } = (await exchanged.json()) as TokenResponse;
			const verified = await createBetterAuthTokenVerifier(server.auth).verify(
				access_token,
				RESOURCE,
			);
			assert.ok(verified.ok, JSON.stringify(verified));
			return verified.principal.scopes;
		};
		const answer = async (toConsent: URL, tick: Record<string, string>) => {
			assert.equal(toConsent.pathname, "/consent");
			const page = await send(`/consent${toConsent.search}`);
			assert.match(await page.text(), /Grant operator access/);
			const oauth_query = toConsent.search.slice(1);
			return locationOf(
				await send("/consent", { accept: "true", oauth_query, ...tick }),
			);
		};
		const wanted = "mail:read operator";

		const plain = await registerClient();
		const asked = await connect(plain, wanted);
		const unticked = await answer(asked.next, {});
		assert.deepEqual(await scopeOf(plain, unticked, asked.verifier), [
			"mail:read",
			"offline_access",
		]);
		const again = await connect(plain, wanted);
		assert.deepEqual(await scopeOf(plain, again.next, again.verifier), [
			"mail:read",
			"offline_access",
		]);

		// A wider request is a new question, with the box, and the tick counts.
		const wider = await connect(plain, "mail:read mail:send operator");
		const ticked = await answer(wider.next, { operator: "true" });
		assert.ok(
			(await scopeOf(plain, ticked, wider.verifier)).includes("operator"),
		);
	});

	it("refuses a real issued token when the host reports its account disabled", async () => {
		assert.equal((await listTools(connectedAccessToken)).status, 200);
		const response = await hosted(true).handle(
			new Request(`${MCP_ORIGIN}/mcp`, {
				headers: { authorization: `Bearer ${connectedAccessToken}` },
			}),
		);
		assert.equal(response.status, 401);
		assert.deepEqual(await response.json(), {
			error: "invalid_token",
			error_description: "The account is disabled",
			resource: RESOURCE,
		});
		assert.match(
			response.headers.get("www-authenticate") ?? "",
			/error_description="The account is disabled"/,
		);
	});

	it("refuses a disabled subject and audits the refusal", async () => {
		const { server, audits } = hosted(true);
		const person = asSubject(ownerId);
		person.set("x-remit-client-ip", "203.0.113.97");
		const response = await server.routes.claimDeviceCode(person, "WRONGCODE");
		assert.equal(response.status, 403);
		assert.deepEqual(
			audits.map((record) => [record.actor, record.outcome]),
			[[ownerId, "RefusedDisabled"]],
		);
	});

	it("shows a disabled subject the refusal on the device page", async () => {
		const response = await hosted(true).handle(
			new Request(`${MCP_ORIGIN}/device`, { headers: asSubject(ownerId) }),
		);
		assert.equal(response.status, 403);
		assert.match(await response.text(), /This account is disabled\./);
	});
});

describe("the connector on the address of the app", () => {
	const ELSEWHERE = "https://evil.example";
	const PEER_HERE = "203.0.113.120";
	let here: ReturnType<typeof buildApp>;

	before(() => {
		here = buildApp(sqliteAuthOn(MAIN_ORIGIN), MAIN_ORIGIN);
	});

	const send = (
		path: string,
		cookie: string,
		init: RequestInit = {},
	): Promise<Response> => {
		const headers = new Headers(init.headers);
		if (cookie) headers.set("cookie", cookie);
		headers.set("x-remit-client-ip", PEER_HERE);
		return here.handler(
			new Request(new URL(path, MAIN_ORIGIN), { ...init, headers }),
		);
	};
	const post = (
		path: string,
		cookie: string,
		fields: Record<string, string>,
		origin = MAIN_ORIGIN,
	): Promise<Response> =>
		send(path, cookie, {
			method: "POST",
			headers: { origin },
			body: new URLSearchParams(fields),
		});

	const pairDevice = async (
		onCode: (userCode: string) => Promise<void>,
	): Promise<string> => {
		let userCode = "";
		const result = await deviceLogin(MAIN_ORIGIN, {
			fetch: (input, init) => send(String(input), "", init),
			print: (line) => {
				userCode = /enter the code (\S+)$/.exec(line)?.[1] ?? userCode;
			},
			sleep: () => onCode(userCode),
		});
		assert.ok(result.ok, JSON.stringify(result));
		const verified = await createBetterAuthTokenVerifier(here.auth).verify(
			result.accessToken,
			mcpResource(MAIN_ORIGIN),
		);
		assert.ok(verified.ok, JSON.stringify(verified));
		return verified.principal.userId;
	};

	it("shows a signed-in browser the question of a device, and refuses an answer from another address", async () => {
		const pairedAs = await pairDevice(async (userCode) => {
			const question = await send(`/device?user_code=${userCode}`, mainCookie);
			assert.equal(question.status, 200);
			assert.match(await question.text(), /Read your mail, drafts and outbox/);

			const answer = { user_code: userCode, action: "approve" };
			const foreign = await post("/device", mainCookie, answer, ELSEWHERE);
			assert.equal(foreign.status, 403);
			const approved = await post("/device", mainCookie, answer);
			assert.equal(approved.status, 200, await approved.clone().text());
		});
		assert.equal(pairedAs, ownerId);
	});

	it("shows a signed-in browser the question of an assistant, and leaves no sign-in of its own behind", async () => {
		const clientId = await registerClient((path, init) => send(path, "", init));
		const authorized = await send(
			authorizeUrl(clientId, pkce().challenge, { withResource: false }),
			mainCookie,
		);
		const toConsent = locationOf(authorized);
		assert.equal(toConsent.pathname, "/consent");
		const question = await send(`/consent${toConsent.search}`, mainCookie);
		assert.match(await question.text(), /Read your mail, drafts and outbox/);

		const answer = { accept: "true", oauth_query: toConsent.search.slice(1) };
		const foreign = await post("/consent", mainCookie, answer, ELSEWHERE);
		assert.equal(foreign.status, 403);
		const allowed = await post("/consent", mainCookie, answer);
		const callback = locationOf(allowed);
		assert.equal(`${callback.origin}${callback.pathname}`, CALLBACK);
		assert.ok(callback.searchParams.get("code"));
		assert.deepEqual(
			[authorized, question, allowed].flatMap((response) =>
				response.headers.getSetCookie(),
			),
			[],
		);
	});

	it("refuses the form to anybody but the person who is signed in to the app", async () => {
		const email = "second@remit.test";
		await mainAuth.api.signUpEmail({
			body: { email, password: PASSWORD, name: "Second" },
		});
		const refused = await post("/login", mainCookie, {
			email,
			password: PASSWORD,
		});
		assert.equal(refused.status, 403);
		assert.match(await refused.text(), /Sign out of the app first/);
		assert.deepEqual(refused.headers.getSetCookie(), []);

		const same = await post("/login", mainCookie, {
			email: EMAIL,
			password: PASSWORD,
		});
		assert.equal(locationOf(same).pathname, "/device");
	});

	it("keeps the form for somebody who isn't signed in", async () => {
		const pairedAs = await pairDevice(async (userCode) => {
			const page = `/device?user_code=${userCode}`;
			const toLogin = locationOf(await send(page, ""));
			assert.equal(toLogin.pathname, "/login");
			assert.equal((await send(`/login${toLogin.search}`, "")).status, 200);
			const signedIn = await post("/login", "", {
				email: EMAIL,
				password: PASSWORD,
				return_to: page,
			});
			const cookie = cookiesOf(signedIn);
			assert.equal((await send(page, cookie)).status, 200);
			const approved = await post("/device", cookie, {
				user_code: userCode,
				action: "approve",
			});
			assert.equal(approved.status, 200, await approved.clone().text());
		});
		assert.equal(pairedAs, ownerId);
	});
});

describe("device authorization (RFC 8628)", () => {
	const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
	let deviceSessionCookie: string;

	const registerDevice = async (peer: string): Promise<string> => {
		const response = await app(
			new Request(`${MCP_ORIGIN}/auth/oauth2/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					grant_types: [DEVICE_GRANT],
					token_endpoint_auth_method: "none",
				}),
			}),
			peer,
		);
		assert.equal(response.status, 201, await response.clone().text());
		return ((await response.json()) as { client_id: string }).client_id;
	};

	before(async () => {
		deviceSessionCookie = await signInCookie();
	});

	const deviceIo = (
		peer: string,
		onSleep: (userCode: string, round: number, ms: number) => Promise<void>,
	): DeviceLoginIo & { lines: string[] } => {
		const lines: string[] = [];
		let round = 0;
		return {
			lines,
			fetch: async (input, init) => {
				const request = new Request(
					input instanceof Request ? input : String(input),
					init,
				);
				if (new URL(request.url).pathname !== "/auth/device/code") {
					return app(request, peer);
				}
				const body = new URLSearchParams(await request.text());
				body.set("scope", `${body.get("scope") ?? ""} operator`.trim());
				return app(new Request(request, { body }), peer);
			},
			print: (line) => lines.push(line),
			sleep: async (ms) => {
				const userCode = /enter the code (\S+)$/.exec(
					[...lines].reverse().find((line) => line.startsWith("Open ")) ?? "",
				)?.[1];
				assert.ok(userCode, `no user code in ${JSON.stringify(lines)}`);
				round += 1;
				await onSleep(userCode, round, ms);
			},
		};
	};

	const decide = async (
		peer: string,
		userCode: string,
		action: "approve" | "deny",
	): Promise<Response> => {
		await app(
			new Request(`${MCP_ORIGIN}/device?user_code=${userCode}`, {
				headers: { cookie: deviceSessionCookie },
			}),
			peer,
		);
		return app(
			new Request(`${MCP_ORIGIN}/device`, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					origin: MCP_ORIGIN,
					cookie: deviceSessionCookie,
				},
				body: new URLSearchParams({ user_code: userCode, action }),
			}),
			peer,
		);
	};

	const updateDeviceCode = (sql: string, ...params: SqliteValue[]): void => {
		database.sqlite.prepare(sql).run(...params);
	};

	const elapse = (userCode: string, ms: number): void =>
		updateDeviceCode(
			"UPDATE mcp_device_code SET last_polled_at = last_polled_at - ? WHERE user_code = ?",
			ms,
			userCode,
		);

	it("approves a device code and renews its token on use past the original expiry", async (t) => {
		const peer = "203.0.113.21";
		const io = deviceIo(peer, async (userCode, round, ms) => {
			if (round === 1) return;
			const page = await app(
				new Request(`${MCP_ORIGIN}/device?user_code=${userCode}`, {
					headers: { cookie: deviceSessionCookie },
				}),
				peer,
			);
			assert.equal(page.status, 200);
			assert.match(await page.text(), new RegExp(`value="${userCode}"`));
			const approved = await decide(peer, userCode, "approve");
			assert.equal(approved.status, 200, await approved.clone().text());
			const outcome = await approved.text();
			assert.match(outcome, /Device connected/);
			assert.ok(outcome.includes(MANAGE_APPS));
			elapse(userCode, ms);
		});

		const result = await deviceLogin(MCP_ORIGIN, io);
		assert.ok(result.ok, JSON.stringify(result));
		assert.match(
			io.lines[0] ?? "",
			/^Open https:\/\/mcp\.remit\.test\/device and enter the code /,
		);
		assert.equal(
			result.command,
			`claude mcp add --transport http remit ${MCP_ORIGIN}/mcp --header "Authorization: Bearer ${result.accessToken}"`,
			"Claude Code takes every word after --header as another header",
		);
		const claims = await claimsOf(result.accessToken);
		assert.ok([claims.aud].flat().includes(RESOURCE));
		assert.equal(
			claims.scope,
			"mail:read mail:rules mail:actions mail:send account calendar",
		);
		assert.equal(claims.exp - claims.iat, DEVICE_TOKEN_TTL_SECONDS);

		const response = await listTools(result.accessToken);
		assert.equal(response.status, 200);
		const rpc = (await response.json()) as {
			result: { tools: { name: string }[] };
		};
		assert.ok(rpc.result.tools.some((tool) => tool.name === "list_threads"));
		const issuedAt = Date.now();
		t.mock.timers.enable({
			apis: ["Date"],
			now: issuedAt + 89 * 24 * 60 * 60 * 1000,
		});
		assert.equal((await listTools(result.accessToken)).status, 200);
		t.mock.timers.setTime(issuedAt + 91 * 24 * 60 * 60 * 1000);
		assert.equal((await listTools(result.accessToken)).status, 200);
	});

	it("lists a device login as its own client and refuses its token once revoked", async () => {
		const peer = "203.0.113.25";
		const io = deviceIo(peer, async (userCode, _round, ms) => {
			const approved = await decide(peer, userCode, "approve");
			assert.equal(approved.status, 200, await approved.clone().text());
			elapse(userCode, ms);
		});
		const result = await deviceLogin(MCP_ORIGIN, io);
		assert.ok(result.ok, JSON.stringify(result));
		assert.equal((await listTools(result.accessToken)).status, 200);
		const deviceClientId = (await claimsOf(result.accessToken)).azp;

		const signedIn = await app(
			new Request(`${MCP_ORIGIN}/auth/mcp/sign-in`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: MCP_ORIGIN },
				body: JSON.stringify({
					email: EMAIL,
					password: PASSWORD,
					oauth_query: "",
				}),
			}),
			peer,
		);
		assert.equal(signedIn.status, 200, await signedIn.clone().text());
		const session = { cookie: cookiesOf(signedIn), origin: MCP_ORIGIN };

		const listed = await app(
			new Request(`${MCP_ORIGIN}/auth/oauth2/get-clients`, {
				headers: session,
			}),
			peer,
		);
		assert.equal(listed.status, 200, await listed.clone().text());
		const clients = (await listed.json()) as {
			client_id: string;
			client_name: string;
		}[];
		assert.deepEqual(
			clients
				.filter((client) => client.client_id === deviceClientId)
				.map((client) => client.client_name),
			["remit mcp login"],
		);

		const revoked = await app(
			new Request(`${MCP_ORIGIN}/auth/oauth2/delete-client`, {
				method: "POST",
				headers: { ...session, "content-type": "application/json" },
				body: JSON.stringify({ client_id: deviceClientId }),
			}),
			peer,
		);
		assert.equal(revoked.status, 200, await revoked.clone().text());

		const refused = await listTools(result.accessToken);
		assert.equal(refused.status, 401);
		assert.match(
			refused.headers.get("www-authenticate") ?? "",
			/error="invalid_token"/,
		);
	});

	it("refuses a denied device code", async () => {
		const peer = "203.0.113.22";
		const io = deviceIo(peer, async (userCode, _round, ms) => {
			const denied = await decide(peer, userCode, "deny");
			assert.equal(denied.status, 200, await denied.clone().text());
			assert.match(await denied.text(), /Device denied/);
			elapse(userCode, ms);
		});
		const result = await deviceLogin(MCP_ORIGIN, io);
		assert.deepEqual(result.ok ? "issued" : result.error, "access_denied");
	});

	it("restarts pairing after expiry and accepts the new code", async () => {
		const peer = "203.0.113.23";
		let expiredCode: string | undefined;
		const io = deviceIo(peer, async (userCode, _round, ms) => {
			if (!expiredCode) {
				expiredCode = userCode;
				updateDeviceCode(
					"UPDATE mcp_device_code SET expires_at = ? WHERE user_code = ?",
					Date.now() - 1000,
					userCode,
				);
				const refused = await decide(peer, userCode, "approve");
				assert.equal(refused.status, 400);
				assert.match(await refused.text(), /expired/i);
			} else {
				assert.notEqual(userCode, expiredCode);
				assert.equal((await decide(peer, userCode, "approve")).status, 200);
				elapse(userCode, ms);
			}
		});
		const result = await deviceLogin(MCP_ORIGIN, io);
		assert.ok(result.ok, JSON.stringify(result));
		assert.ok(io.lines.includes("Pairing expired. Requesting a new code."));
	});

	const waitFor = async (
		t: TestContext,
		peer: string,
		minutes: number,
		wire = (send: () => Promise<Response>) => send(),
	) => {
		const start = Date.now();
		t.mock.timers.enable({ apis: ["Date"], now: start });
		const io = deviceIo(peer, async (userCode, _round, ms) => {
			t.mock.timers.setTime(Date.now() + ms);
			const waited = Date.now() - start;
			if (waited - ms < minutes * 60_000 && waited >= minutes * 60_000) {
				assert.equal((await decide(peer, userCode, "approve")).status, 200);
			}
		});
		const result = await deviceLogin(MCP_ORIGIN, {
			...io,
			fetch: (input, init) =>
				String(input).endsWith("/oauth2/token")
					? wire(() => io.fetch(input, init))
					: io.fetch(input, init),
		});
		return { result, waitedMs: Date.now() - start };
	};

	it("signs in after an approval in the last of the thirty minutes", async (t) => {
		const { result, waitedMs } = await waitFor(t, "203.0.113.26", 29);
		assert.ok(result.ok, JSON.stringify(result));
		assert.ok(waitedMs < 30 * 60_000);
		assert.equal((await listTools(result.accessToken)).status, 200);
	});

	it("goes on waiting when it is told that it asks too much", async (t) => {
		let asked = 0;
		const { result } = await waitFor(t, "203.0.113.27", 1, async (send) => {
			asked += 1;
			return asked === 2
				? Response.json({ message: "Too many requests." }, { status: 429 })
				: send();
		});
		assert.ok(result.ok, JSON.stringify(result));
	});

	it("stops when the code runs out and it only hears that it asks too much", async (t) => {
		const { result, waitedMs } = await waitFor(t, "203.0.113.29", 60, () =>
			Promise.resolve(new Response("Busy", { status: 429 })),
		);
		assert.equal(result.ok ? "issued" : result.error, "slow_down");
		assert.ok(waitedMs >= 30 * 60_000 && waitedMs < 40 * 60_000);
	});

	it("tries twenty codes a minute for one address, and no right one after them", async (t) => {
		const peer = "203.0.113.28";
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const post = async (path: string, fields: Record<string, string>) =>
			app(
				new Request(`${MCP_ORIGIN}${path}`, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams(fields),
				}),
				peer,
			);
		const client_id = await registerDevice(peer);
		const authorized = await post("/auth/device/code", { client_id });
		const { device_code } = (await authorized.json()) as {
			device_code: string;
		};
		const ask = async (code: string) =>
			(
				await post("/auth/oauth2/token", {
					grant_type: DEVICE_GRANT,
					client_id,
					device_code: code,
				})
			).status;
		for (let minute = 0; minute < 3; minute += 1) {
			const statuses: number[] = [];
			for (let i = 0; i < 25; i += 1) statuses.push(await ask(`wrong-${i}`));
			assert.deepEqual(
				statuses,
				statuses.map((_, i) => (i < 20 ? 400 : 429)),
			);
			// Another answer than a wrong one gets would let somebody go on guessing.
			assert.equal(await ask(device_code), 429);
			t.mock.timers.setTime(Date.now() + 60_000);
		}
	});

	it("refuses a device code for an unregistered client", async () => {
		const peer = "203.0.113.24";
		const authorization = await app(
			new Request(`${MCP_ORIGIN}/auth/device/code`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ client_id: "unregistered-client" }),
			}),
			peer,
		);
		assert.equal(authorization.status, 400);
		assert.equal(
			((await authorization.json()) as { error: string }).error,
			"invalid_client",
		);
	});
});

describe("the token door", () => {
	const API = `${MCP_ORIGIN}/mcp/api`;
	const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
	const PERMISSIONS =
		"mail:read mail:rules mail:actions mail:send account calendar";
	let cookie: string;
	let labels: string;

	before(async () => {
		callerAddress = "203.0.113.40";
		cookie = await signInCookie();
		const account = await seedAccount(store, {
			accountConfigId: deriveAccountConfigId(ownerId),
		});
		await store.label.create({
			accountConfigId: account.accountConfigId,
			name: "Invoices",
			color: "Blue",
		});
		labels = `/accounts/${account.accountId}/labels`;
	});
	// The registration limit counts per address.
	beforeEach(() => {
		callerAddress = `203.0.113.${Number(callerAddress.split(".")[3]) + 1}`;
	});
	after(() => {
		callerAddress = PEER;
	});

	const registerWith = (body: Record<string, unknown>): Promise<Response> =>
		call("/auth/oauth2/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "remit on test-laptop",
				grant_types: [DEVICE_GRANT],
				token_endpoint_auth_method: "none",
				resources: [API],
				...body,
			}),
		});

	const post = async (
		path: string,
		fields: Record<string, string>,
	): Promise<Record<string, string>> => {
		const response = await form(path, fields);
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json()) as Record<string, string>;
	};

	const approve = async (userCode: string): Promise<string> => {
		const page = await call(`/device?user_code=${userCode}`, {
			headers: { cookie },
		});
		const approved = await form(
			"/device",
			{ user_code: userCode, action: "approve" },
			cookie,
		);
		assert.equal(approved.status, 200, await approved.clone().text());
		return page.text();
	};

	const signIn = async (scope = PERMISSIONS) => {
		const registered = await registerWith({});
		assert.equal(registered.status, 201, await registered.clone().text());
		const { client_id: clientId } = (await registered.json()) as {
			client_id: string;
		};
		const code = await post("/auth/device/code", {
			client_id: clientId,
			scope,
			resource: API,
		});
		const page = await approve(String(code.user_code));
		const issued = await post("/auth/oauth2/token", {
			grant_type: DEVICE_GRANT,
			device_code: String(code.device_code),
			client_id: clientId,
			resource: API,
		});
		return { clientId, token: String(issued.access_token), issued, page };
	};

	const api = (
		bearer: string | undefined,
		path: string,
		init: RequestInit = {},
	): Promise<Response> =>
		call(`/mcp/api${path}`, {
			...init,
			headers: {
				"content-type": "application/json",
				...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
			},
		});

	const refusedWith = async (
		response: Response,
		status: number,
	): Promise<unknown> => {
		assert.equal(response.status, status, await response.clone().text());
		assert.equal(response.headers.get("content-type"), "application/json");
		return response.json();
	};

	it("says where to sign in, and for which permissions", async () => {
		const metadata = await call(
			"/.well-known/oauth-protected-resource/mcp/api",
		);
		assert.deepEqual(await metadata.json(), {
			resource: API,
			authorization_servers: [MCP_ORIGIN],
			scopes_supported: PERMISSIONS.split(" "),
			bearer_methods_supported: ["header"],
		});
		const refused = await api(undefined, labels);
		assert.equal(
			refused.headers.get("www-authenticate"),
			`Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp/api"`,
		);
		assert.deepEqual(await refusedWith(refused, 401), {
			code: "unauthorized",
			message: "Sign in first.",
		});
	});

	it("lists labels for a command line, and no tools", async () => {
		const { token: bearer } = await signIn();
		const listed = await api(bearer, labels);
		assert.equal(listed.status, 200, await listed.clone().text());
		assert.equal(listed.headers.get("content-type"), "application/json");
		assert.ok(listed.headers.get("x-correlation-id"));
		const { items } = (await listed.json()) as { items: { name: string }[] };
		assert.deepEqual(
			items.map((label) => label.name),
			["Invoices"],
		);
		assert.equal((await listTools(bearer)).status, 401);
	});

	it("shows which computer asks, and for what, before anybody approves", async () => {
		const { page } = await signIn("mail:read");
		assert.match(page, /remit on test-laptop/);
		assert.match(page, /Read your mail, drafts and outbox/);
		assert.doesNotMatch(page, /Compose and send mail/);
	});

	it("hands the body on to the operation", async () => {
		const { token: bearer } = await signIn("mail:rules");
		const refused = await api(bearer, labels, {
			method: "POST",
			body: JSON.stringify({ name: "Taxes" }),
		});
		const { message } = (await refusedWith(refused, 400)) as {
			message: string;
		};
		assert.match(message, /color/);
	});

	it("refuses a delete to a sign-in that may only read", async () => {
		const { token: bearer } = await signIn("mail:read");
		assert.equal((await api(bearer, labels)).status, 200);
		const refused = await api(bearer, "/messages/delete", {
			method: "POST",
			body: JSON.stringify({ messageIds: [] }),
		});
		assert.deepEqual(await refusedWith(refused, 403), {
			code: "forbidden",
			message: "This sign-in lacks the permission mail:actions.",
			details: { scope: "mail:actions" },
		});
	});

	it("refuses an assistant, whether a browser or a code signed it in", async () => {
		let userCode = "";
		const device = await deviceLogin(MCP_ORIGIN, {
			fetch: (input, init) => app(new Request(input, init), callerAddress),
			print: (line) => {
				userCode = /enter the code (\S+)$/.exec(line)?.[1] ?? userCode;
			},
			sleep: async () => {
				await approve(userCode);
			},
		});
		assert.ok(device.ok, JSON.stringify(device));
		for (const bearer of [device.accessToken, connectedAccessToken]) {
			assert.equal((await listTools(bearer)).status, 200);
			assert.deepEqual(await refusedWith(await api(bearer, labels), 401), {
				code: "unauthorized",
				message: "The access token is for a different resource",
			});
		}
	});

	it("gives an API token only to a client that signs in with a code", async () => {
		for (const grant_types of [
			["authorization_code"],
			[DEVICE_GRANT, "authorization_code"],
			[DEVICE_GRANT, "refresh_token"],
		]) {
			const refused = await registerWith({
				grant_types,
				redirect_uris: [CALLBACK],
			});
			assert.equal(refused.status, 400, grant_types.join(" "));
			assert.match(await refused.text(), /device code only/);
		}
		const url = new URL(
			authorizeUrl(await registerClient(), pkce().challenge),
			MCP_ORIGIN,
		);
		url.searchParams.set("resource", API);
		const answer = await call(`${url.pathname}${url.search}`, {
			headers: { cookie },
		});
		const said = `${answer.status} ${answer.headers.get("location")} ${await answer.text()}`;
		assert.match(said, /invalid_target|not linked/, said);
	});

	it("never gives a code the permission to run the server", async () => {
		const { issued } = await signIn("mail:read operator");
		assert.equal(issued.scope, "mail:read");
	});

	it("stays signed in while it is used at least every ten years", async (t) => {
		const { token: bearer, issued } = await signIn();
		assert.equal(Number(issued.expires_in), COMMAND_LINE_TOKEN_TTL_SECONDS);
		const now = Date.now();
		const year = 365 * 24 * 60 * 60 * 1000;
		t.mock.timers.enable({ apis: ["Date"], now: now + 9 * year });
		assert.equal((await api(bearer, labels)).status, 200);
		// The wrong door must not shorten it to what an assistant gets.
		assert.equal((await listTools(bearer)).status, 401);
		t.mock.timers.setTime(now + 18 * year);
		assert.equal((await api(bearer, labels)).status, 200);
	});

	it("neither sees nor disconnects an app, and shuts when the web app disconnects it", async () => {
		const { token: bearer, clientId } = await signIn();
		for (const [method, path] of [
			["GET", "/connected-apps"],
			["DELETE", `/connected-apps/${clientId}`],
		] as const) {
			const refused = await api(bearer, path, { method });
			const { code } = (await refusedWith(refused, 403)) as { code: string };
			assert.equal(code, "forbidden");
		}
		const listed = await connectedApps.list(ownerId);
		assert.deepEqual(
			listed.find((app) => app.clientId === clientId)?.permissions,
			describeScopes(PERMISSIONS.split(" ")),
		);
		assert.equal((await api(bearer, labels)).status, 200);
		await connectedApps.disconnect(ownerId, clientId);
		await refusedWith(await api(bearer, labels), 401);
	});

	it("clears the connected app when the command line signs itself out", async () => {
		const { token: bearer, clientId } = await signIn();
		const other = await signIn();
		const revoke = (client_id: string) =>
			form("/auth/oauth2/revoke", { client_id, token: bearer });

		await revoke(other.clientId);
		assert.equal((await api(bearer, labels)).status, 200);

		assert.equal((await revoke(clientId)).status, 200);
		await refusedWith(await api(bearer, labels), 401);
		const left = (await connectedApps.list(ownerId)).map((app) => app.clientId);
		assert.ok(!left.includes(clientId));
		assert.ok(left.includes(other.clientId));
		assert.equal((await api(other.token, labels)).status, 200);
	});
});

describe("a revoked or disabled user at the connector (#1519)", () => {
	let people: PeopleAdmin;

	before(async () => {
		callerAddress = "203.0.113.150";
		people = await createPeopleDirectory({
			auth: mainAuth,
			store: mainStore,
			baseURL: MAIN_ORIGIN,
		});
	});

	after(() => {
		callerAddress = PEER;
		people.close();
	});

	const signInFrom = async (
		clientIp: string,
		email: string,
		password: string,
	): Promise<Response> => {
		const { challenge } = pkce();
		const toLogin = locationOf(
			await call(authorizeUrl(await registerClient(), challenge)),
		);
		return app(
			new Request(`${MCP_ORIGIN}/login`, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					origin: MCP_ORIGIN,
				},
				body: new URLSearchParams({
					email,
					password,
					oauth_query: toLogin.search.slice(1),
				}),
			}),
			clientIp,
		);
	};

	it("refuses an MCP access token once its user's password is reset", async () => {
		const signedIn = await signInFrom("203.0.113.151", EMAIL, PASSWORD);
		const cookie = cookiesOf(signedIn);
		const clientId = await registerClient();
		const { verifier, challenge } = pkce();
		const code = await authorizeSignedIn(clientId, challenge, cookie);
		const { body } = await exchange(clientId, code, verifier);
		assert.ok(body.access_token);
		assert.equal((await listTools(body.access_token)).status, 200);

		assert.ok(await people.resetByEmail(EMAIL));

		const refused = await listTools(body.access_token);
		assert.equal(refused.status, 401);
	});

	it("refuses a disabled user's MCP sign-in after a right password", async () => {
		const email = "disabled@remit.test";
		const signedUp = await mainAuth.api.signUpEmail({
			body: { email, password: PASSWORD, name: "Disabled" },
			asResponse: true,
		});
		assert.equal(signedUp.status, 200);
		database.sqlite
			.prepare("UPDATE auth_user SET disabled = 1 WHERE email = ?")
			.run(email);

		const refused = await signInFrom("203.0.113.152", email, PASSWORD);
		assert.equal(refused.status, 403);
		assert.equal(refused.headers.getSetCookie().length, 0);
		assert.equal(
			(await signInFrom("203.0.113.152", email, "wrong password")).status,
			401,
		);
	});
});
