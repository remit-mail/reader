import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, mock, test } from "node:test";
import {
	createAuth,
	createJwtVerifier,
	openIdentityStore,
	resolveVerifierConfig,
	signPersonToken,
	toNodeHandler,
} from "@remit/auth-service";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import type { APIGatewayProxyEvent, Context } from "aws-lambda";
import { lambdaHandler } from "./api-fixture.js";
import { testApiConfig } from "./config/test-config.js";
import {
	_setVerifierForTest,
	identityFromSelfHostRequest,
	type SelfHost,
} from "./jwt-auth.js";
import type { HandlerIdentity } from "./types.js";

const buildEvent = (
	overrides: Partial<APIGatewayProxyEvent> = {},
): APIGatewayProxyEvent =>
	({
		headers: {},
		requestContext: {},
		...overrides,
	}) as APIGatewayProxyEvent;

const APP = "https://mail.example.com";

const KIM = { sub: "person-1", email: "kim@example.com" };
const SESSION = { ...KIM, expiresAt: 1_800_000_000_000 };

const NO_BYPASS: SelfHost = {
	localIdentity: { kind: "anonymous" },
	publicOrigin: APP,
	sessionPerson: async (headers) =>
		headers.get("cookie") === "session=kim" ? SESSION : null,
};

afterEach(() => {
	_setVerifierForTest(null);
});

test("a valid token is the caller it names", async () => {
	_setVerifierForTest(async () => ({ sub: "user-abc", email: "a@b.com" }));
	const event = buildEvent({
		headers: { Authorization: "Bearer good.token.here" },
	});

	assert.deepEqual(await identityFromSelfHostRequest(event, NO_BYPASS), {
		kind: "user",
		accountConfigId: deriveAccountConfigId("user-abc"),
		sub: "user-abc",
		email: "a@b.com",
	});
});

test("an invalid token is an anonymous caller", async () => {
	_setVerifierForTest(async () => {
		throw new Error("bad signature");
	});
	const event = buildEvent({ headers: { authorization: "Bearer bad.token" } });

	assert.deepEqual(await identityFromSelfHostRequest(event, NO_BYPASS), {
		kind: "anonymous",
	});
});

test("no token with a local bypass configured is the pinned user", async () => {
	const pinned: HandlerIdentity = {
		kind: "user",
		accountConfigId: "some-config-id",
		sub: "some-config-id",
		email: "dev@example.com",
	};

	assert.deepEqual(
		await identityFromSelfHostRequest(buildEvent(), {
			...NO_BYPASS,
			localIdentity: pinned,
		}),
		pinned,
	);
});

test("no token and no bypass is an anonymous caller", async () => {
	assert.deepEqual(await identityFromSelfHostRequest(buildEvent(), NO_BYPASS), {
		kind: "anonymous",
	});
});

const withSession = (
	httpMethod: string,
	headers: Record<string, string> = {},
): Promise<HandlerIdentity> =>
	identityFromSelfHostRequest(
		buildEvent({ httpMethod, headers: { cookie: "session=kim", ...headers } }),
		NO_BYPASS,
	);

test("a session cookie is the person it belongs to, for a read and for a write from the app", async () => {
	const kim = {
		kind: "user",
		accountConfigId: deriveAccountConfigId(KIM.sub),
		...SESSION,
	};

	assert.deepEqual(await withSession("GET"), kim);
	assert.deepEqual(await withSession("POST", { origin: APP }), kim);
	assert.deepEqual(await withSession("GET", { cookie: "session=old" }), {
		kind: "anonymous",
	});
});

test("a write with only the cookie from anywhere but the app is refused with a 403", async () => {
	const refused = { statusCode: 403 };

	await assert.rejects(
		withSession("DELETE", { origin: "https://other.example.com" }),
		refused,
	);
	await assert.rejects(withSession("DELETE"), refused);
});

test("a token decides over the cookie, and can write from anywhere", async () => {
	_setVerifierForTest(async (token) => {
		if (token !== "good") throw new Error("bad signature");
		return { sub: "user-abc", email: "a@b.com" };
	});
	const identity = await withSession("POST", { authorization: "Bearer good" });

	assert.equal(identity.kind === "user" && identity.sub, "user-abc");
	assert.deepEqual(await withSession("GET", { authorization: "Bearer bad" }), {
		kind: "anonymous",
	});
});

test("pre-injected claims (edge tier) short-circuit verification", async () => {
	_setVerifierForTest(async () => {
		throw new Error("verifier must not be called");
	});
	const event = buildEvent({
		requestContext: {
			authorizer: { claims: { sub: "edge-user", email: "e@b.com" } },
		} as unknown as APIGatewayProxyEvent["requestContext"],
	});

	const identity = await identityFromSelfHostRequest(event, NO_BYPASS);

	assert.equal(identity.kind === "user" && identity.sub, "edge-user");
});

test("a token that another process of the server signs is the person it is for", async (t) => {
	const signerOf = async (secret: string) => {
		const directory = mkdtempSync(join(tmpdir(), "remit-jwt-auth-"));
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		createShippedSqliteFiles(directory);
		const connectionString = join(directory, "app.db");
		const open = async () =>
			createAuth(
				{
					connectionString,
					secret,
					baseURL: "https://mail.example.com",
					selfSignUpEnabled: false,
					signInEnabled: true,
				},
				await openIdentityStore(connectionString),
			);
		return { backend: await open(), other: await open() };
	};
	const own = await signerOf("secret-of-this-server-0123456789abcdef");
	const foreign = await signerOf("secret-of-another-server-0123456789ab");
	const server = createServer(toNodeHandler(own.backend)).listen(0);
	t.after(() => server.close());
	await once(server, "listening");
	const address = server.address();
	assert.ok(typeof address === "object" && address);
	_setVerifierForTest(
		createJwtVerifier({
			...resolveVerifierConfig("https://mail.example.com"),
			jwksUrl: `http://127.0.0.1:${address.port}/api/auth/jwks`,
		}),
	);
	const callerOf = (token: string) =>
		identityFromSelfHostRequest(
			buildEvent({ headers: { authorization: `Bearer ${token}` } }),
			NO_BYPASS,
		);
	const token = await signPersonToken(own.other, KIM);
	assert.deepEqual(await callerOf(token), {
		kind: "user",
		accountConfigId: deriveAccountConfigId("person-1"),
		...KIM,
	});
	assert.deepEqual(await callerOf(await signPersonToken(foreign.other, KIM)), {
		kind: "anonymous",
	});

	mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
	t.after(() => mock.timers.reset());
	assert.deepEqual(await callerOf(token), { kind: "anonymous" });
});

test("a self-host request with an invalid token answers 401 with correlation id and CORS headers", async () => {
	_setVerifierForTest(async () => {
		throw new Error("bad signature");
	});
	const handler = lambdaHandler(
		async () => {
			throw new Error("a refused request must not build a client");
		},
		testApiConfig({
			auth: {
				mode: "BetterAuthJwt",
				signIn: "Enabled",
				selfSignUp: "Enabled",
				contentSigningSecret: "s".repeat(32),
			},
		}),
	);

	const result = await handler(
		buildEvent({
			httpMethod: "GET",
			path: "/calendars",
			headers: { authorization: "Bearer bad.token" },
		}),
		{ awsRequestId: "req-invalid-token" } as Context,
	);

	assert.equal(result.statusCode, 401);
	assert.equal(result.headers?.["x-correlation-id"], "req-invalid-token");
	assert.equal(result.headers?.["Access-Control-Allow-Origin"], "*");
	assert.deepEqual(JSON.parse(result.body), {
		code: "unauthorized",
		message: "Unauthorized",
	});
});
