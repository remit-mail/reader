/**
 * A provider that remit has never heard of, from its first sign-in to signing in
 * again. All that is known about it is the entry in the provider list below.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type {
	AccountResponse,
	ConfigDescriptionResponse,
	TestConnectionResponse,
} from "@remit/api-openapi-types";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import {
	createAccessTokenService,
	type ListedProvider,
	RefreshTokenError,
} from "@remit/mail-oauth-service";
import { resolveConnectionCredentials } from "@remit/mailbox-service";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { _resetForTest, type RemitClient } from "../service/data-client.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import { cookieOfStart } from "./sign-in-cookie-fixture.js";

const WEB_ORIGIN = "https://mail.example.com";
const EMAIL = "person@example.com";
const { Mail, Calendar } = AccountService;

let refreshToken: string;
let ended: Set<string>;
let email: string;

const example: ListedProvider = {
	client: {
		clientId: "example-client",
		clientSecret: "example-secret",
		redirectUri: `${WEB_ORIGIN}/api/accounts/oauth/example/callback`,
		services: [Mail, Calendar],
	},
	provider: {
		key: "example",
		name: "Example",
		outsideClassificationNeedsConsent: false,
		signIn: {
			authorizationUrl: ({ state, services }) =>
				`https://example.test/authorize?${new URLSearchParams({ state, scope: services.join(" ") })}`,
			redeem: async (_code, services) => ({
				providerAccountId: "example-person-1",
				email,
				refreshToken,
				grantedScopes: [...services],
			}),
			servicesGranted: (scopes) =>
				[Mail, Calendar].filter((service) => scopes.includes(service)),
			refresh: async (token, service) => {
				if (ended.has(token)) {
					throw new RefreshTokenError({
						kind: "reauth-required",
						code: "ended",
					});
				}
				return {
					accessToken: `access for ${token}`,
					expiresAt: Math.floor(Date.now() / 1000) + 3600,
					grantedScopes: [service],
				};
			},
			sameMailbox: (a, b) => a === b,
		},
		mail: {
			imap: {
				host: "imap.example.test",
				port: 993,
				tls: true,
				startTls: false,
			},
			smtp: {
				host: "smtp.example.test",
				port: 465,
				tls: true,
				startTls: false,
			},
			imapHosts: ["imap.example.test"],
			savesSentCopy: false,
			emptiedByServer: [],
		},
	},
};
const withoutClient: ListedProvider = {
	provider: { ...example.provider, key: "clientless", name: "Clientless" },
};
const providers = async () => [example, withoutClient];

let handler: ReturnType<typeof telemetryHandler>;
let client: RemitClient;
let cleanup: () => void;

const request = (
	sub: string,
	httpMethod: string,
	path: string,
	body: unknown = null,
	queryStringParameters: Record<string, string> | null = null,
	cookie?: string,
): Promise<APIGatewayProxyResult> =>
	handler(
		{
			httpMethod,
			path,
			headers: { "content-type": "application/json", cookie },
			queryStringParameters,
			body: body === null ? null : JSON.stringify(body),
			requestContext: {
				authorizer: { claims: { sub, email: `${sub}@example.com` } },
			},
		} as unknown as APIGatewayProxyEvent,
		{ awsRequestId: `req-${randomUUID()}`, functionName: "test" },
	);

const signIn = async (sub: string, body: object): Promise<string> => {
	const started = await request(
		sub,
		"POST",
		"/accounts/oauth/example/start",
		body,
	);
	assert.equal(started.statusCode, 200, started.body);
	const page = new URL(JSON.parse(started.body).authorizationUrl);
	const state = page.searchParams.get("state") ?? "";
	const back = await request(
		sub,
		"GET",
		"/accounts/oauth/example/callback",
		null,
		{ code: "code", state },
		cookieOfStart(state),
	);
	assert.equal(back.statusCode, 302, back.body);
	return String(back.headers?.Location);
};

const onlyAccount = async (sub: string) => {
	const accounts = await client.account.listAllByAccountConfig(
		deriveAccountConfigId(sub),
	);
	assert.equal(accounts.length, 1);
	return accounts[0];
};

const connectedTo = (accountId: string): string =>
	`${WEB_ORIGIN}/settings/accounts?provider=example&connected=${accountId}`;

before(async () => {
	_resetForTest();
	process.env.FAKE_KMS_DATAKEY = "0".repeat(64);
	process.env.AWS_REGION = "eu-west-1";
	process.env.AWS_ACCESS_KEY_ID = "test";
	process.env.AWS_SECRET_ACCESS_KEY = "test";
	({ client, cleanup } = await createCalendarSqliteClient(providers));
	handler = telemetryHandler(
		client,
		testApiConfig({
			auth: {
				mode: "BetterAuthJwt",
				signIn: "Enabled",
				selfSignUp: "Enabled",
				contentSigningSecret: "a-signing-secret-of-at-least-32-characters",
			},
			corsAllowedOrigins: [WEB_ORIGIN],
			providers,
		}),
	);
});

beforeEach(() => {
	refreshToken = "first-token";
	ended = new Set();
	email = EMAIL;
});

after(() => {
	_resetForTest();
	cleanup();
});

describe("a provider that only the host knows", () => {
	it("signs a person in, asks for it again when it ended, and keeps the account", async () => {
		const sub = randomUUID();

		const connected = await signIn(sub, { services: [Mail, Calendar] });

		const account = await onlyAccount(sub);
		assert.equal(connected, connectedTo(account.accountId));
		assert.equal(account.authType, AccountAuthType.Oauth);
		assert.equal(account.provider, "example");
		assert.equal(account.providerAccountId, "example-person-1");
		assert.equal(account.imapHost, "imap.example.test");
		assert.equal(account.smtpHost, "smtp.example.test");

		ended.add("first-token");
		const tested = await request(sub, "POST", "/accounts/test-connection", {
			accountId: account.accountId,
			username: EMAIL,
			imapHost: "imap.example.test",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
		});
		assert.equal(tested.statusCode, 200, tested.body);
		assert.equal(
			(JSON.parse(tested.body) as TestConnectionResponse).imapError,
			"reauth_required",
		);
		await client.account.update(account.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});

		refreshToken = "second-token";
		const again = await signIn(sub, { email: EMAIL });

		const renewed = await onlyAccount(sub);
		assert.equal(again, connectedTo(account.accountId));
		assert.equal(renewed.accountId, account.accountId);
		assert.equal(renewed.connectionState, ConnectionState.NotAuthenticated);
		assert.deepEqual(renewed.syncedServices, [Mail, Calendar]);
		assert.deepEqual(
			await resolveConnectionCredentials(renewed, {
				secrets: client.secrets,
				tokenService: createAccessTokenService(providers),
				persistRotatedToken: async () => {},
			}),
			{
				status: "resolved",
				credentials: {
					kind: "accessToken",
					accessToken: "access for second-token",
				},
			},
		);
	});

	it("turns a service off, and names its own start for one it was never given", async () => {
		const sub = randomUUID();
		await signIn(sub, { services: [Mail] });
		const { accountId } = await onlyAccount(sub);
		const patch = (syncedServices: string[]) =>
			request(sub, "PATCH", `/accounts/${accountId}`, { syncedServices });

		const kept = await patch([Mail]);
		const refused = await patch([Mail, Calendar]);

		assert.equal(kept.statusCode, 200, kept.body);
		assert.equal(
			(JSON.parse(kept.body) as AccountResponse).authType,
			AccountAuthType.Oauth,
		);
		assert.equal(refused.statusCode, 400);
		assert.match(refused.body, /POST \/accounts\/oauth\/example\/start/);
	});

	it("refuses a person without an address, because it may not be theirs", async () => {
		const sub = randomUUID();
		email = "";

		assert.equal(
			await signIn(sub, { services: [Calendar] }),
			`${WEB_ORIGIN}/settings/accounts?provider=example&oauthError=missing_email`,
		);
	});

	it("never takes the place of an app password", async () => {
		const sub = randomUUID();
		const accountConfigId = deriveAccountConfigId(sub);
		const addAccount = () =>
			client.account.create({
				accountConfigId,
				email: EMAIL,
				username: EMAIL,
				passwordHash: "app-password-ciphertext",
				imapHost: "imap.example.test",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				isActive: true,
				connectionState: ConnectionState.Authenticated,
			});
		const { accountId } = await addAccount();

		const beside = await signIn(sub, { services: [Mail] });

		assert.notEqual(beside, connectedTo(accountId));
		await client.account.delete(beside.split("connected=")[1]);
		await signIn(sub, { services: [Calendar] });
		const before = await onlyAccount(sub);
		assert.equal(
			await signIn(sub, { services: [Mail] }),
			`${WEB_ORIGIN}/settings/accounts?provider=example&oauthError=mail_uses_app_password`,
		);
		assert.deepEqual(await onlyAccount(sub), before);
	});

	it("shows an account that ended for its mail, and one that this version doesn't know", async () => {
		const sub = randomUUID();
		await signIn(sub, { services: [Mail] });
		const { accountId } = await onlyAccount(sub);
		const shown = async () => {
			const response = await request(sub, "GET", "/config");
			assert.equal(response.statusCode, 200, response.body);
			const [account] = (JSON.parse(response.body) as ConfigDescriptionResponse)
				.accounts;
			return account.signIn?.state;
		};

		assert.equal(await shown(), "Active");
		await client.account.update(accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});
		assert.equal(await shown(), "Ended");
		await client.account.update(accountId, { provider: "unlisted" });
		assert.equal(await shown(), undefined);
	});

	it("answers 404 to a start without a client, listed or not", async () => {
		for (const key of ["clientless", "unknown"]) {
			const response = await request(
				randomUUID(),
				"POST",
				`/accounts/oauth/${key}/start`,
				{},
			);

			assert.equal(response.statusCode, 404, key);
		}
	});
});
