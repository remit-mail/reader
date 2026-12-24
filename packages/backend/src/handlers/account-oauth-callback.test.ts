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
import { after, before, describe, it } from "node:test";
import { AccountService } from "@remit/domain-enums";
import { microsoftProvider } from "@remit/provider-microsoft";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { signState } from "../oauth-state.js";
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

const jwt = (claims: Record<string, unknown>): string =>
	[
		Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
		Buffer.from(JSON.stringify(claims), "utf8").toString("base64url"),
		"signature-not-checked-here",
	].join(".");

/** Microsoft's token endpoint, close enough for the one call the callback makes. */
const startTokenEndpoint = async (): Promise<string> => {
	tokenEndpoint = createServer((_request, response) => {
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
): Promise<APIGatewayProxyResult> =>
	handler(
		{
			httpMethod: "GET",
			path: CALLBACK_PATH,
			headers: {},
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
			providers: async () => [
				microsoftProvider({
					client: {
						clientId: "callback-test-client-id",
						clientSecret: CLIENT_SECRET,
						redirectUri: `${WEB_ORIGIN}${CALLBACK_PATH}`,
						services: Object.values(AccountService),
					},
					overrides: { tokenEndpoint: tokenEndpointUrl },
				}),
			],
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
		const accountConfigId = randomUUID();
		const state = await signState(
			{
				accountConfigId,
				nonce: "nonce",
				services: [AccountService.Mail],
			},
			CLIENT_SECRET,
		);

		const response = await callback({ code: "auth-code", state });

		assert.equal(response.statusCode, 302, response.body);
		const location = headerOf(response, "location");
		assert.ok(location, "a redirect without a Location header is a blank page");
		const [connected] =
			await client.account.listAllByAccountConfig(accountConfigId);
		assert.ok(connected, "the callback stored the account it redirects to");
		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(connected.accountId)}`,
		);
	});

	it("sets Microsoft's mail servers when an account is connected again", async () => {
		const accountConfigId = "cfg-reconnect";
		const consent = async () =>
			callback({
				code: "auth-code",
				state: await signState(
					{ accountConfigId, nonce: "nonce", services: [AccountService.Mail] },
					CLIENT_SECRET,
				),
			});
		await consent();
		const [first] =
			await client.account.listAllByAccountConfig(accountConfigId);
		assert.ok(first);
		await client.account.update(first.accountId, {
			imapHost: "imap.example.com",
			imapPort: 143,
			smtpHost: "smtp.example.com",
			smtpPort: 25,
		});

		await consent();

		const [again, ...others] =
			await client.account.listAllByAccountConfig(accountConfigId);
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
