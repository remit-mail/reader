/**
 * The browser Microsoft sends back, and where it ends up.
 *
 * The callback answers a redirect, so the whole response is its Location
 * header: an answer that arrives without it is a blank page with the account
 * either connected or not and no way to tell. Driven through the real OpenAPI
 * document and the self-host request path, so what is asserted is what a
 * self-hosted deployment writes onto the wire — the header included, which a
 * handler returning a bare `{statusCode, headers}` shape lost on the way out.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { after, before, describe, it } from "node:test";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import { noopLogger } from "@remit/logger";
import {
	connectProvider,
	createAccessTokenService,
	type ProviderList,
} from "@remit/mail-oauth-service";
import {
	encryptRefreshToken,
	resolveConnectionCredentials,
} from "@remit/mailbox-service";
import { microsoftPlugin } from "@remit/provider-microsoft";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { type OAuthState, signState } from "../oauth-state.js";
import { _resetForTest, type RemitClient } from "../service/data-client.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";

const CLIENT_SECRET = "callback-test-client-secret";
const WEB_ORIGIN = "https://mail.example.com";
const CALLBACK_PATH = "/accounts/oauth/microsoft/callback";

let handler: (
	event: APIGatewayProxyEvent,
	context: unknown,
) => Promise<APIGatewayProxyResult>;
let client: RemitClient;
let cleanup: () => void;
let tokenEndpoint: Server;
let codesRedeemed = 0;
let refreshed: (string | null)[] = [];
let providers: ProviderList;

const jwt = (claims: Record<string, unknown>): string =>
	[
		Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
		Buffer.from(JSON.stringify(claims), "utf8").toString("base64url"),
		"signature-not-checked-here",
	].join(".");

/** Microsoft's token endpoint, close enough for the one call the callback makes. */
const startTokenEndpoint = async (): Promise<string> => {
	tokenEndpoint = createServer(async (request, response) => {
		const form = new URLSearchParams(await text(request));
		if (form.has("code")) codesRedeemed += 1;
		else refreshed.push(form.get("refresh_token"));
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(
			JSON.stringify({
				access_token: "access-token",
				refresh_token: "refresh-token",
				id_token: jwt({ preferred_username: "matthijs@example.com" }),
				scope:
					"https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
				expires_in: 3600,
			}),
		);
	});
	await new Promise<void>((resolve) => tokenEndpoint.listen(0, resolve));
	const { port } = tokenEndpoint.address() as AddressInfo;
	return `http://127.0.0.1:${port}/token`;
};

const callback = (
	query: Record<string, string>,
	cookie?: string,
	path = CALLBACK_PATH,
): Promise<APIGatewayProxyResult> =>
	handler(
		{
			httpMethod: "GET",
			path,
			headers: { cookie },
			queryStringParameters: query,
			body: null,
			requestContext: {},
		} as unknown as APIGatewayProxyEvent,
		{ awsRequestId: `req-${randomUUID()}`, functionName: "test" },
	);

const headerOf = (
	response: APIGatewayProxyResult,
	name: string,
): string | undefined => {
	for (const [key, value] of Object.entries(response.headers ?? {})) {
		if (key.toLowerCase() === name) return String(value);
	}
	return undefined;
};

/** One browser: it keeps the cookies it gets and sends them back. */
const openBrowser = () => {
	const jar = new Map<string, string>();
	const keepCookie = (response: APIGatewayProxyResult) => {
		const [pair, ...attributes] = (
			headerOf(response, "set-cookie") ?? ""
		).split("; ");
		const [name, value] = pair.split("=");
		if (attributes.includes("Max-Age=0")) jar.delete(name);
		else if (name) jar.set(name, value);
		return response;
	};
	return {
		start: async (sub: string, email?: string) => {
			const response = keepCookie(
				await handler(
					{
						httpMethod: "POST",
						path: "/accounts/oauth/microsoft/start",
						headers: { "content-type": "application/json" },
						queryStringParameters: null,
						body: JSON.stringify({ email }),
						requestContext: {
							authorizer: { claims: { sub, email: `${sub}@example.com` } },
						},
					} as unknown as APIGatewayProxyEvent,
					{ awsRequestId: `req-${randomUUID()}`, functionName: "test" },
				),
			);
			assert.equal(response.statusCode, 200, response.body);
			const page = new URL(JSON.parse(response.body).authorizationUrl);
			const state = page.searchParams.get("state");
			assert.ok(state);
			return { response, state };
		},
		finish: async (state: string) =>
			keepCookie(
				await callback(
					{ code: "auth-code", state },
					[...jar].map((pair) => pair.join("=")).join("; "),
				),
			),
	};
};

const accountsOf = (sub: string) =>
	client.account.listAllByAccountConfig(deriveAccountConfigId(sub));

const assertAsksToStartAgain = (response: APIGatewayProxyResult): void => {
	assert.equal(response.statusCode, 400);
	assert.equal(headerOf(response, "content-type"), "text/html; charset=utf-8");
	assert.match(response.body, /connect the mailbox again/);
	assert.ok(response.body.includes(`<a href="${WEB_ORIGIN}">Open Remit</a>`));
};

before(async () => {
	_resetForTest();
	const tokenEndpointUrl = await startTokenEndpoint();
	// The self-host key that encrypts the stored refresh token.
	process.env.FAKE_KMS_DATAKEY = "0".repeat(64);
	// Static credentials so the best-effort sync enqueue fails against the local
	// queue instead of walking the instance-metadata chain for a minute.
	process.env.AWS_REGION = "eu-west-1";
	process.env.AWS_ACCESS_KEY_ID = "test";
	process.env.AWS_SECRET_ACCESS_KEY = "test";
	providers = async () => [
		connectProvider(
			microsoftPlugin,
			{
				clientId: "callback-test-client-id",
				clientSecret: CLIENT_SECRET,
				redirectUri: `${WEB_ORIGIN}${CALLBACK_PATH}`,
				services: Object.values(AccountService),
			},
			{ tokenEndpoint: tokenEndpointUrl },
		),
	];
	({ client, cleanup } = await createCalendarSqliteClient());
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

after(async () => {
	_resetForTest();
	cleanup();
	await new Promise<void>((resolve) => tokenEndpoint.close(() => resolve()));
});

describe("the Microsoft OAuth callback", () => {
	it("sends the consenting browser on to the connected account", async () => {
		const sub = randomUUID();
		const browser = openBrowser();
		const { state } = await browser.start(sub);

		const response = await browser.finish(state);

		assert.equal(response.statusCode, 302, response.body);
		const location = headerOf(response, "location");
		assert.ok(location, "a redirect without a Location header is a blank page");
		const [connected] = await accountsOf(sub);
		assert.ok(connected, "the callback stored the account it redirects to");
		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(connected.accountId)}`,
		);
	});

	it("sets Microsoft's mail servers when an account is connected again", async () => {
		const sub = randomUUID();
		const browser = openBrowser();
		const consent = async () =>
			browser.finish((await browser.start(sub, "matthijs@example.com")).state);
		await consent();
		const [first] = await accountsOf(sub);
		assert.ok(first);
		await client.account.update(first.accountId, {
			imapHost: "imap.example.com",
			imapPort: 143,
			smtpHost: "smtp.example.com",
			smtpPort: 25,
		});

		await consent();

		const [again, ...others] = await accountsOf(sub);
		assert.equal(others.length, 0);
		assert.equal(again?.imapHost, first.imapHost);
		assert.equal(again?.imapPort, first.imapPort);
		assert.equal(again?.smtpHost, first.smtpHost);
		assert.equal(again?.smtpPort, first.smtpPort);
	});

	it("sends a refused consent back with the reason Microsoft gave", async () => {
		const response = await callback({
			error: "access_denied",
			error_description: "The person pressed Cancel.",
		});

		assert.equal(response.statusCode, 302, response.body);
		assert.equal(
			headerOf(response, "location"),
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&oauthError=access_denied`,
		);
	});
});

it("answers 404 to the callback of a provider that isn't listed", async () => {
	const response = await callback(
		{ code: "auth-code", state: "state" },
		undefined,
		"/accounts/oauth/unknown/callback",
	);

	assert.equal(response.statusCode, 404);
});

describe("a Microsoft account from before the calendar went", () => {
	const signedInBefore = async (
		sub: string,
		service: keyof typeof AccountService,
	) => {
		const { accountConfigId } = await ensureAccountConfig(
			client.accountConfig,
			deriveAccountConfigId(sub),
		);
		return client.account.create({
			accountConfigId,
			email: "Matthijs@example.com",
			username: "Matthijs@example.com",
			authType: AccountAuthType.Oauth,
			provider: "microsoft",
			syncedServices: [AccountService[service]],
			grantedScopes: ["https://graph.microsoft.com/Calendars.Read"],
			oauthRefreshTokenHash: await encryptRefreshToken(
				"token-from-before",
				client.secrets,
			),
			imapHost: "outlook.office365.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
	};

	it("gets its mail token from the refresh token it has", async () => {
		const account = await signedInBefore(randomUUID(), "Mail");
		refreshed = [];

		const resolution = await resolveConnectionCredentials(account, {
			secrets: client.secrets,
			tokenService: createAccessTokenService(providers, noopLogger),
			accounts: client.account,
		});

		assert.equal(resolution.status, "resolved");
		assert.deepEqual(refreshed, ["token-from-before"]);
	});

	for (const service of ["Mail", "Calendar"] as const) {
		it(`signs in again for its mail when it had ${service}`, async () => {
			const sub = randomUUID();
			const { accountId } = await signedInBefore(sub, service);
			const browser = openBrowser();

			const { state } = await browser.start(sub, "matthijs@example.com");
			const response = await browser.finish(state);

			assert.equal(
				headerOf(response, "location"),
				`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(accountId)}`,
			);
			const [account, ...others] = await accountsOf(sub);
			assert.equal(others.length, 0);
			assert.equal(account?.accountId, accountId);
			assert.deepEqual(account?.syncedServices, [AccountService.Mail]);
		});
	}
});

describe("the browser that finishes a sign-in", () => {
	it("gets a cookie for this sign-in when it starts", async () => {
		const { response } = await openBrowser().start(randomUUID());

		assert.match(
			headerOf(response, "set-cookie") ?? "",
			/^__Host-remit-sign-in-[0-9a-f]{32}=1; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/,
		);
	});

	it("is the one that started it", async () => {
		const sub = randomUUID();
		const browser = openBrowser();
		const { state } = await browser.start(sub);
		const other = openBrowser();
		await other.start(randomUUID());
		const redeemedBefore = codesRedeemed;

		assertAsksToStartAgain(await openBrowser().finish(state));
		assertAsksToStartAgain(await other.finish(state));

		assert.equal(codesRedeemed, redeemedBefore);
		assert.deepEqual(await accountsOf(sub), []);
		assert.equal((await browser.finish(state)).statusCode, 302);
		assert.equal((await accountsOf(sub)).length, 1);
	});

	it("can have two sign-ins open next to each other", async () => {
		const sub = randomUUID();
		const browser = openBrowser();
		const first = await browser.start(sub);
		const second = await browser.start(sub);

		assert.equal((await browser.finish(first.state)).statusCode, 302);
		assert.equal((await browser.finish(second.state)).statusCode, 302);
		assert.equal((await accountsOf(sub)).length, 1);
	});

	it("finishes a sign-in once", async () => {
		const browser = openBrowser();
		const { state } = await browser.start(randomUUID());
		assert.equal((await browser.finish(state)).statusCode, 302);

		assertAsksToStartAgain(await browser.finish(state));
	});

	for (const [when, expiresAt] of [
		["its time is over", Date.now() - 1],
		["it has no end time", undefined],
	] as const) {
		it(`starts again when ${when}`, async () => {
			const sub = randomUUID();
			const state = await signState(
				{
					accountConfigId: deriveAccountConfigId(sub),
					nonce: "nonce",
					expiresAt,
					services: [AccountService.Mail],
					picked: [AccountService.Mail],
				} as OAuthState,
				CLIENT_SECRET,
			);

			assertAsksToStartAgain(
				await callback(
					{ code: "auth-code", state },
					"__Host-remit-sign-in-nonce=1",
				),
			);
			assert.deepEqual(await accountsOf(sub), []);
		});
	}
});
