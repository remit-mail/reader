import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type {
	AccountResponse,
	AccountService as AccountServiceName,
} from "@remit/api-openapi-types";
import type { AccountItem } from "@remit/data-ports";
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
import {
	MICROSOFT_SERVICE_SCOPES,
	microsoftPlugin,
} from "@remit/provider-microsoft";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { telemetryHandler } from "../api-fixture.js";
import { testApiConfig } from "../config/test-config.js";
import { signState } from "../oauth-state.js";
import { _resetForTest, type RemitClient } from "../service/data-client.js";
import { createCalendarSqliteClient } from "./calendar-sqlite-fixture.js";
import { cookieOfStart } from "./sign-in-cookie-fixture.js";

const CLIENT_SECRET = "consent-test-client-secret";
const WEB_ORIGIN = "https://mail.example.com";
const GRAPH = "https://graph.microsoft.com/";
const MAIL_SCOPES = [...MICROSOFT_SERVICE_SCOPES[AccountService.Mail]];
const CALENDAR_SCOPES = [...MICROSOFT_SERVICE_SCOPES[AccountService.Calendar]];

let handler: (
	event: APIGatewayProxyEvent,
	context: unknown,
) => Promise<APIGatewayProxyResult>;
let client: RemitClient;
let cleanup: () => void;
let tokenEndpoint: Server;
let withheld: Set<string>;
let chosenAtMicrosoft: string;
let redemptions: string[][];
let presented: (string | null)[];
let providers: ProviderList;

const jwt = (claims: Record<string, unknown>): string =>
	[
		Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
		Buffer.from(JSON.stringify(claims), "utf8").toString("base64url"),
		"signature-not-checked-here",
	].join(".");

const readBody = async (request: AsyncIterable<Buffer>): Promise<string> => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
};

const startTokenEndpoint = async (): Promise<string> => {
	tokenEndpoint = createServer(async (request, response) => {
		const form = new URLSearchParams(await readBody(request));
		const requested = (form.get("scope") ?? "").split(" ").filter(Boolean);
		redemptions.push(requested);
		presented.push(form.get("refresh_token"));
		const granted = requested.filter((scope) => !withheld.has(scope));
		const resourceScopes = granted.filter((scope) => scope.includes("://"));
		if (resourceScopes.length === 0) {
			response.writeHead(400, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({ error: "invalid_grant", error_codes: [65001] }),
			);
			return;
		}
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(
			JSON.stringify({
				access_token: "access-token",
				refresh_token: `refresh-token-${redemptions.length}`,
				id_token: jwt({ preferred_username: chosenAtMicrosoft }),
				expires_in: 3600,
				scope: granted
					.map((scope) =>
						scope.startsWith(GRAPH) ? scope.slice(GRAPH.length) : scope,
					)
					.join(" "),
			}),
		);
	});
	await new Promise<void>((resolve) => tokenEndpoint.listen(0, resolve));
	const { port } = tokenEndpoint.address() as AddressInfo;
	return `http://127.0.0.1:${port}/token`;
};

const headerOf = (
	response: APIGatewayProxyResult,
	name: string,
): string | undefined => {
	for (const [key, value] of Object.entries(response.headers ?? {})) {
		if (key.toLowerCase() === name) return String(value);
	}
	return undefined;
};

const request = (
	sub: string,
	httpMethod: string,
	path: string,
	body: unknown,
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

const startConsent = async (
	sub: string,
	services: AccountServiceName[] | undefined,
): Promise<URL> => {
	const response = await request(
		sub,
		"POST",
		"/accounts/oauth/microsoft/start",
		{
			email: "person@example.com",
			services,
		},
	);
	assert.equal(response.statusCode, 200, response.body);
	return new URL(
		(JSON.parse(response.body) as { authorizationUrl: string })
			.authorizationUrl,
	);
};

const consent = async (
	sub: string,
	services: AccountServiceName[] | undefined,
): Promise<string> => {
	const authorizationUrl = await startConsent(sub, services);
	const state = authorizationUrl.searchParams.get("state");
	assert.ok(state, "the authorization URL carries the signed state");
	return comeBack(sub, state);
};

const comeBack = async (sub: string, state: string): Promise<string> => {
	const response = await request(
		sub,
		"GET",
		"/accounts/oauth/microsoft/callback",
		null,
		{ code: "auth-code", state },
		cookieOfStart(state),
	);
	assert.equal(response.statusCode, 302, response.body);
	const location = headerOf(response, "location");
	assert.ok(location, "the callback answers with a Location");
	return location;
};

const onlyAccount = async (sub: string) => {
	const accounts = await client.account.listAllByAccountConfig(
		deriveAccountConfigId(sub),
	);
	assert.equal(accounts.length, 1, "the consent wrote exactly one account");
	return accounts[0];
};

const patchServices = (
	sub: string,
	accountId: string,
	syncedServices: AccountServiceName[],
): Promise<APIGatewayProxyResult> =>
	request(sub, "PATCH", `/accounts/${accountId}`, { syncedServices });

before(async () => {
	_resetForTest();
	const tokenEndpointUrl = await startTokenEndpoint();
	process.env.FAKE_KMS_DATAKEY = "0".repeat(64);
	process.env.AWS_REGION = "eu-west-1";
	process.env.AWS_ACCESS_KEY_ID = "test";
	process.env.AWS_SECRET_ACCESS_KEY = "test";
	providers = async () => [
		connectProvider(
			microsoftPlugin,
			{
				clientId: "consent-test-client-id",
				clientSecret: CLIENT_SECRET,
				redirectUri: `${WEB_ORIGIN}/accounts/oauth/microsoft/callback`,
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

beforeEach(() => {
	withheld = new Set();
	chosenAtMicrosoft = "person@example.com";
	redemptions = [];
	presented = [];
});

after(async () => {
	_resetForTest();
	cleanup();
	await new Promise<void>((resolve) => tokenEndpoint.close(() => resolve()));
});

describe("the Microsoft consent for the services an account syncs", () => {
	it("asks for the calendar scope only when the start names Calendar", async () => {
		const sub = randomUUID();

		const mailOnly = (
			await startConsent(sub, [AccountService.Mail])
		).searchParams
			.get("scope")
			?.split(" ");
		const calendarOnly = (
			await startConsent(sub, [AccountService.Calendar])
		).searchParams
			.get("scope")
			?.split(" ");

		assert.ok(mailOnly);
		assert.ok(calendarOnly);
		assert.deepEqual(
			mailOnly.filter((scope) => scope.includes("://")),
			MAIL_SCOPES,
		);
		assert.deepEqual(
			calendarOnly.filter((scope) => scope.includes("://")),
			CALENDAR_SCOPES,
		);
		assert.ok(calendarOnly.includes("offline_access"));
	});

	it("creates a calendar-only account holding the calendar grant", async () => {
		const sub = randomUUID();

		const location = await consent(sub, [AccountService.Calendar]);

		const account = await onlyAccount(sub);
		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(account.accountId)}`,
		);
		assert.deepEqual(account.syncedServices, [AccountService.Calendar]);
		assert.deepEqual(account.grantedScopes, CALENDAR_SCOPES);
		// The version before this one can't read the new form.
		assert.equal(account.authType, AccountAuthType.OauthMicrosoft);
		assert.equal(account.provider, "");
		assert.deepEqual(redemptions, [
			[...CALENDAR_SCOPES, "offline_access", "openid", "email"],
		]);
	});

	it("turns on only the mail when the consent comes back without the calendar scope", async () => {
		const sub = randomUUID();
		withheld = new Set(CALENDAR_SCOPES);

		const location = await consent(sub, [
			AccountService.Mail,
			AccountService.Calendar,
		]);

		const account = await onlyAccount(sub);
		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(account.accountId)}&missingServices=Calendar`,
		);
		assert.deepEqual(account.syncedServices, [AccountService.Mail]);
	});

	it("adds calendar to a mail account through a second consent", async () => {
		const sub = randomUUID();
		await consent(sub, [AccountService.Mail]);
		const mailAccount = await onlyAccount(sub);
		assert.deepEqual(mailAccount.grantedScopes, MAIL_SCOPES);

		const refused = await patchServices(sub, mailAccount.accountId, [
			AccountService.Mail,
			AccountService.Calendar,
		]);
		assert.equal(refused.statusCode, 400, refused.body);
		const { message } = JSON.parse(refused.body) as { message: string };
		assert.match(message, /granted scopes lack Calendar/);
		assert.match(message, /POST \/accounts\/oauth\/microsoft\/start/);

		redemptions = [];
		await consent(sub, [AccountService.Mail, AccountService.Calendar]);

		const reconnected = await onlyAccount(sub);
		assert.equal(reconnected.accountId, mailAccount.accountId);
		assert.deepEqual(reconnected.syncedServices, [
			AccountService.Mail,
			AccountService.Calendar,
		]);
		assert.deepEqual(reconnected.grantedScopes, [
			...MAIL_SCOPES,
			...CALENDAR_SCOPES,
		]);
		assert.deepEqual(
			redemptions.map((scopes) => scopes.filter((s) => s.includes("://"))),
			[MAIL_SCOPES, CALENDAR_SCOPES],
		);

		const mailAgain = await patchServices(sub, mailAccount.accountId, [
			AccountService.Mail,
		]);
		assert.equal(mailAgain.statusCode, 200, mailAgain.body);
		const both = await patchServices(sub, mailAccount.accountId, [
			AccountService.Calendar,
			AccountService.Mail,
		]);
		assert.equal(both.statusCode, 200, both.body);
		assert.deepEqual(
			(JSON.parse(both.body) as AccountResponse).syncedServices,
			[AccountService.Mail, AccountService.Calendar],
		);
	});
});

describe("an account that already signed in with Microsoft", () => {
	const REDEEMED_BOTH = [MAIL_SCOPES, CALENDAR_SCOPES];
	const NEW_FORM = { authType: AccountAuthType.Oauth, provider: "microsoft" };

	/** The columns the callback wrote at af64f1ef, and none that came later. */
	const signedInBefore = async (
		sub: string,
		form: Partial<Pick<AccountItem, "authType" | "provider">> = {},
	) => {
		const { accountConfigId } = await ensureAccountConfig(
			client.accountConfig,
			deriveAccountConfigId(sub),
		);
		return client.account.create({
			accountConfigId,
			email: "Person@example.com",
			username: "Person@example.com",
			authType: AccountAuthType.OauthMicrosoft,
			syncedServices: [AccountService.Mail, AccountService.Calendar],
			grantedScopes: [...MAIL_SCOPES, ...CALENDAR_SCOPES],
			oauthRefreshTokenHash: await encryptRefreshToken(
				"token-from-before",
				client.secrets,
			),
			oauthTokenUpdatedAt: 1,
			imapHost: "outlook.office365.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			smtpEnabled: true,
			smtpHost: "smtp.office365.com",
			smtpPort: 587,
			smtpTls: false,
			smtpStartTls: true,
			isActive: true,
			connectionState: ConnectionState.ReauthRequired,
			lastError: "Microsoft ended the sign-in",
			...form,
		});
	};

	const assertSignedInAgain = async (
		sub: string,
		accountId: string,
		location: string,
	): Promise<void> => {
		const account = await onlyAccount(sub);
		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&connected=${encodeURIComponent(accountId)}`,
		);
		assert.equal(account.accountId, accountId);
		assert.deepEqual(account.syncedServices, [
			AccountService.Mail,
			AccountService.Calendar,
		]);
		assert.deepEqual(account.grantedScopes, [
			...MAIL_SCOPES,
			...CALENDAR_SCOPES,
		]);
		assert.equal(account.connectionState, ConnectionState.NotAuthenticated);
		assert.equal(account.lastError, undefined);
		assert.deepEqual(
			redemptions.map((scopes) => scopes.filter((s) => s.includes("://"))),
			REDEEMED_BOTH,
		);
	};

	for (const [name, form] of [
		["old", {}],
		["new", NEW_FORM],
	] as const) {
		it(`gets its mail token from the refresh token it already had, in the ${name} form`, async () => {
			const account = await signedInBefore(randomUUID(), form);

			const resolution = await resolveConnectionCredentials(account, {
				secrets: client.secrets,
				tokenService: createAccessTokenService(providers, noopLogger),
				accounts: client.account,
			});

			assert.deepEqual(resolution, {
				status: "resolved",
				credentials: { kind: "accessToken", accessToken: "access-token" },
				refreshTokenHash: (await client.account.get(account.accountId))
					.oauthRefreshTokenHash,
			});
			assert.deepEqual(presented, ["token-from-before"]);
			assert.deepEqual(redemptions, [
				[...MAIL_SCOPES, "offline_access", "openid", "email"],
			]);
		});

		it(`keeps mail and calendar when it signs in again with only its address, in the ${name} form`, async () => {
			const sub = randomUUID();
			const { accountId, authType, provider } = await signedInBefore(sub, form);

			const page = await startConsent(sub, undefined);
			assert.deepEqual(
				page.searchParams
					.get("scope")
					?.split(" ")
					.filter((scope) => scope.includes("://")),
				[...MAIL_SCOPES, ...CALENDAR_SCOPES],
			);

			await assertSignedInAgain(
				sub,
				accountId,
				await comeBack(sub, page.searchParams.get("state") ?? ""),
			);
			const account = await onlyAccount(sub);
			assert.equal(account.authType, authType);
			assert.equal(account.provider, provider);
		});
	}

	// Such a state names mail alone: one of a sign-in that named no address, or
	// one that named another address.
	it("keeps mail and calendar when the state doesn't know about the calendar", async () => {
		const sub = randomUUID();
		const { accountId } = await signedInBefore(sub);

		await assertSignedInAgain(
			sub,
			accountId,
			await comeBack(
				sub,
				await signState(
					{
						accountConfigId: deriveAccountConfigId(sub),
						nonce: "nonce",
						expiresAt: Date.now() + 60_000,
						provider: "microsoft",
						services: [AccountService.Mail],
						picked: [AccountService.Mail],
					},
					CLIENT_SECRET,
				),
			),
		);
	});

	it("turns nothing on in another mailbox that the person chose at Microsoft", async () => {
		const sub = randomUUID();
		const { accountId } = await signedInBefore(sub);
		chosenAtMicrosoft = "other@example.com";

		await consent(sub, [AccountService.Mail]);

		const accounts = await client.account.listAllByAccountConfig(
			deriveAccountConfigId(sub),
		);
		const other = accounts.find((account) => account.accountId !== accountId);
		assert.equal(accounts.length, 2);
		assert.equal(other?.email, "other@example.com");
		assert.deepEqual(other.syncedServices, [AccountService.Mail]);
	});

	it("keeps its old sign-in when the new one leaves the calendar out", async () => {
		const sub = randomUUID();
		await signedInBefore(sub);
		const before = await onlyAccount(sub);
		withheld = new Set(CALENDAR_SCOPES);

		const location = await consent(sub, undefined);

		assert.equal(
			location,
			`${WEB_ORIGIN}/settings/accounts?provider=microsoft&oauthError=scope_not_granted&oauthEmail=person%40example.com&missingServices=Calendar`,
		);
		assert.deepEqual(await onlyAccount(sub), before);
	});
});
