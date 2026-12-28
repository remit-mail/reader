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
	ConfigImportReport,
	TestConnectionResponse,
} from "@remit/api-openapi-types";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import { noopLogger } from "@remit/logger";
import {
	type AccountProvider,
	createAccessTokenService,
	type ListedProvider,
	RefreshTokenError,
	type SignInGrant,
} from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import { resolveConnectionCredentials } from "@remit/mailbox-service";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { _resetForTest, type RemitClient } from "../service/data-client.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import { letInAtEveryImapServer } from "./imap-login-fixture.js";
import { cookieOfStart } from "./sign-in-cookie-fixture.js";

const WEB_ORIGIN = "https://mail.example.com";
const EMAIL = "person@example.com";
const { Mail, Calendar } = AccountService;

let refreshToken: string;
let ended: Set<string>;
let email: string;
let smtp: SignInGrant["smtp"];

const giving = madeUpProvider().signIn;
const example: ListedProvider = {
	client: {
		clientId: "example-client",
		clientSecret: "example-secret",
		redirectUri: `${WEB_ORIGIN}/api/accounts/oauth/example/callback`,
		services: [Mail, Calendar],
	},
	provider: madeUpProvider({
		signIn: {
			...giving,
			redeem: async (code, services) => ({
				...(await giving.redeem(code, services)),
				email,
				refreshToken,
				smtp,
			}),
			refresh: async (token, service) => {
				if (ended.has(token)) {
					throw new RefreshTokenError({
						kind: "reauth-required",
						code: "ended",
					});
				}
				return giving.refresh(token, service);
			},
		},
		// So an app password there doesn't take its sign-in.
		mailServer: undefined,
		calendar: {} as AccountProvider["calendar"],
	}),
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
	await letInAtEveryImapServer(client);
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
	smtp = undefined;
});

after(() => {
	_resetForTest();
	cleanup();
});

describe("a provider that only the host knows", () => {
	it("sends the mail of a person through a server of their own", async () => {
		const sub = randomUUID();
		smtp = {
			host: "smtp-personal.example.test",
			port: 587,
			tls: false,
			startTls: true,
		};

		await signIn(sub, { services: [Mail] });

		const { imapHost, smtpHost, smtpPort, smtpTls, smtpStartTls } =
			await onlyAccount(sub);
		assert.equal(imapHost, "imap.example.test");
		assert.deepEqual(
			{ host: smtpHost, port: smtpPort, tls: smtpTls, startTls: smtpStartTls },
			smtp,
		);
	});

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
		// The first test hears that it ended, and the second finds no token any more.
		for (const _ of [1, 2]) {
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
			assert.equal((await onlyAccount(sub)).oauthRefreshTokenHash, undefined);
		}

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
				tokenService: createAccessTokenService(providers, noopLogger),
				accounts: client.account,
			}),
			{
				status: "resolved",
				credentials: {
					kind: "accessToken",
					accessToken: "access for second-token",
				},
				refreshTokenHash: renewed.oauthRefreshTokenHash,
			},
		);
	});

	it("moves an account to another remit, where the person signs in again", async () => {
		const from = randomUUID();
		await signIn(from, { services: [Mail, Calendar] });
		const { accountId: sourceId } = await onlyAccount(from);
		const exported = await request(from, "GET", "/config/export");
		assert.equal(exported.statusCode, 200, exported.body);
		// Both people share one database here, so the id can't be in it twice.
		const accountId = `${sourceId.slice(0, -1)}${sourceId.endsWith("0") ? "1" : "0"}`;
		const document = JSON.parse(
			JSON.stringify(JSON.parse(exported.body).document).replaceAll(
				sourceId,
				accountId,
			),
		);

		const to = randomUUID();
		const imported = await request(to, "POST", "/config/import", {
			mode: "apply",
			document,
		});

		assert.equal(imported.statusCode, 200, imported.body);
		const report = JSON.parse(imported.body) as ConfigImportReport;
		assert.deepEqual(report.accountsNeedingCredentials, [accountId]);
		assert.deepEqual(report.warnings, []);
		assert.equal((await onlyAccount(to)).oauthRefreshTokenHash, undefined);

		const connected = await signIn(to, { email: EMAIL });

		assert.equal(connected, connectedTo(accountId));
		const account = await onlyAccount(to);
		assert.equal(account.accountId, accountId);
		assert.deepEqual(account.syncedServices, [Mail, Calendar]);
		assert.equal(account.connectionState, ConnectionState.NotAuthenticated);
		assert.ok(account.oauthRefreshTokenHash);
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
		await ensureAccountConfig(client.accountConfig, accountConfigId);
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

	it("keeps from which day the account reads its mail through the sign-in", async () => {
		const sub = randomUUID();
		const DAY = "2025-12-28T00:00:00+01:00";
		const shown = async () => {
			const response = await request(sub, "GET", "/config");
			const { accounts } = JSON.parse(
				response.body,
			) as ConfigDescriptionResponse;
			return accounts.map(({ syncFrom }) => syncFrom);
		};
		await signIn(sub, { services: [Mail], syncFrom: DAY });
		assert.deepEqual(await shown(), [DAY]);
		// Signing in again without a choice changes nothing.
		await signIn(sub, { services: [Mail] });
		assert.deepEqual(await shown(), [DAY]);

		const { accountId } = await onlyAccount(sub);
		const save = (body: unknown) =>
			request(sub, "PATCH", `/accounts/${accountId}`, body);
		for (const syncFrom of [
			12,
			null,
			"12",
			"2025-12-28",
			"2025-12-28T00:00:00",
			"2025-13-01T00:00:00Z",
		]) {
			assert.equal((await save({ syncFrom })).statusCode, 400);
			const start = await request(
				sub,
				"POST",
				"/accounts/oauth/example/start",
				{
					syncFrom,
				},
			);
			assert.equal(start.statusCode, 400);
		}
		assert.equal((await save({ displayName: "Mine" })).statusCode, 200);
		assert.deepEqual(await shown(), [DAY]);
		// In Beirut the clock skips midnight on this day.
		for (const syncFrom of [
			"2025-03-30T01:00:00+03:00",
			"1970-01-01T00:00:00+00:00",
		]) {
			await signIn(sub, { services: [Mail], syncFrom });
			assert.deepEqual(await shown(), [syncFrom]);
		}
		const saved = await save({ syncFrom: "" });
		assert.equal((JSON.parse(saved.body) as AccountResponse).syncFrom, "");
		assert.deepEqual(await shown(), [""]);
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
