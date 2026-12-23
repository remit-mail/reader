import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import {
	RefreshTokenError,
	type SignInClient,
} from "@remit/mail-oauth-service";
import { microsoftProvider } from "./index.js";

const IMAP = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP = "https://outlook.office.com/SMTP.Send";
const CALENDAR = "https://graph.microsoft.com/Calendars.Read";
const SESSION = "offline_access openid email";

const client: SignInClient = {
	clientId: "client-id",
	clientSecret: "client-secret",
	redirectUri: "https://mail.example.com/callback",
	services: [AccountService.Mail, AccountService.Calendar],
};
const { signIn } = microsoftProvider({ client }).provider;

const idToken = (claims: Record<string, unknown>): string =>
	`header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

let sent: { url: string; form: Record<string, string> }[];
let answers: Response[];

const issued = (fields: Record<string, unknown>): Response =>
	Response.json({ access_token: "access", expires_in: 3600, ...fields });

beforeEach(() => {
	sent = [];
	answers = [];
	mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		sent.push({
			url,
			form: Object.fromEntries(new URLSearchParams(String(init.body))),
		});
		return answers.shift() ?? assert.fail("one call more than expected");
	});
});

afterEach(() => mock.restoreAll());

describe("Microsoft's sign-in page", () => {
	test("is asked for every service at once", () => {
		const url = new URL(
			signIn.authorizationUrl({
				state: "signed-state",
				services: [AccountService.Calendar, AccountService.Mail],
				email: "person@example.com",
			}),
		);

		assert.equal(
			url.origin + url.pathname,
			"https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		);
		assert.deepEqual(Object.fromEntries(url.searchParams), {
			client_id: "client-id",
			response_type: "code",
			scope: `${IMAP} ${SMTP} ${CALENDAR} ${SESSION}`,
			redirect_uri: client.redirectUri,
			state: "signed-state",
			login_hint: "person@example.com",
		});
	});

	test("gets no hint without an address", () => {
		const url = signIn.authorizationUrl({
			state: "signed-state",
			services: [AccountService.Mail],
		});

		assert.equal(new URL(url).searchParams.has("login_hint"), false);
	});
});

describe("redeeming a code at Microsoft", () => {
	test("takes one token per service, each with the newest refresh token", async () => {
		answers = [
			issued({
				refresh_token: "first",
				id_token: idToken({ preferred_username: "person@example.com" }),
				scope: `${IMAP} ${SMTP}`,
			}),
			issued({ refresh_token: "second", scope: "Calendars.Read openid" }),
		];

		const grant = await signIn.redeem("code", [
			AccountService.Calendar,
			AccountService.Mail,
		]);

		assert.deepEqual(
			sent.map(({ form }) => form),
			[
				{
					grant_type: "authorization_code",
					code: "code",
					redirect_uri: client.redirectUri,
					client_id: "client-id",
					client_secret: "client-secret",
					scope: `${IMAP} ${SMTP} ${SESSION}`,
				},
				{
					grant_type: "refresh_token",
					refresh_token: "first",
					client_id: "client-id",
					client_secret: "client-secret",
					scope: `${CALENDAR} ${SESSION}`,
				},
			],
		);
		assert.deepEqual(grant, {
			providerAccountId: "",
			email: "person@example.com",
			refreshToken: "second",
			grantedScopes: [IMAP, SMTP, CALENDAR],
		});
	});

	test("tells what the person gave when a service is missing from the consent", async () => {
		answers = [
			issued({
				refresh_token: "first",
				id_token: idToken({ email: "person@example.com" }),
				scope: `${IMAP} ${SMTP}`,
			}),
			Response.json(
				{ error: "invalid_grant", error_codes: [65001] },
				{ status: 400 },
			),
		];

		const grant = await signIn.redeem("code", client.services);

		assert.equal(grant.refreshToken, "first");
		assert.deepEqual(signIn.servicesGranted(grant.grantedScopes), [
			AccountService.Mail,
		]);
	});

	for (const [name, claims, email] of [
		["the user name", { preferred_username: "a@example.com" }, "a@example.com"],
		["the email", { email: "b@example.com" }, "b@example.com"],
		["the upn", { upn: "c@example.com" }, "c@example.com"],
		["nothing", {}, ""],
	] as const) {
		test(`reads the address from ${name} in the ID token`, async () => {
			answers = [issued({ id_token: idToken(claims) })];

			assert.equal(
				(await signIn.redeem("code", [AccountService.Mail])).email,
				email,
			);
		});
	}
});

describe("refreshing a token at Microsoft", () => {
	test("asks for the scopes of that one service", async () => {
		answers = [issued({ refresh_token: "newer", scope: `${IMAP} ${SMTP}` })];

		const { expiresAt: _soon, ...token } = await signIn.refresh(
			"stored",
			AccountService.Mail,
		);

		assert.deepEqual(sent, [
			{
				url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
				form: {
					grant_type: "refresh_token",
					refresh_token: "stored",
					client_id: "client-id",
					client_secret: "client-secret",
					scope: `${IMAP} ${SMTP} ${SESSION}`,
				},
			},
		]);
		assert.deepEqual(token, {
			accessToken: "access",
			refreshToken: "newer",
			grantedScopes: [IMAP, SMTP],
		});
	});

	for (const [status, body, kind] of [
		[400, { error: "invalid_grant", error_codes: [70008] }, "reauth-required"],
		[400, { error: "invalid_grant", error_codes: [70011] }, "reauth-required"],
		[400, { error: "some_error", error_codes: [70008] }, "reauth-required"],
		[400, { error: "invalid_scope", error_codes: [70011] }, "config"],
		[401, { error: "invalid_client" }, "config"],
		[429, { error: "too_many_requests" }, "transient"],
		[503, { error: "server_error" }, "transient"],
		[400, { error: "some_error" }, "transient"],
	] as const) {
		test(`reads ${status} ${JSON.stringify(body)} as ${kind}`, async () => {
			answers = [Response.json(body, { status })];

			await assert.rejects(
				signIn.refresh("a-secret-token", AccountService.Mail),
				(error: unknown) => {
					assert.ok(error instanceof RefreshTokenError);
					assert.deepEqual(error.error, { kind, code: body.error });
					assert.ok(!error.message.includes("a-secret-token"));
					return true;
				},
			);
		});
	}
});

describe("Microsoft without a client", () => {
	const { provider } = microsoftProvider({});

	test("still knows its permissions, addresses and mail servers", () => {
		assert.deepEqual(provider.signIn.servicesGranted([IMAP, SMTP]), [
			AccountService.Mail,
		]);
		assert.ok(
			provider.signIn.sameMailbox("Person@Example.com", "person@example.com"),
		);
		assert.ok(
			!provider.signIn.sameMailbox("per.son@example.com", "person@example.com"),
		);
		assert.equal(provider.mail?.imap.host, "outlook.office365.com");
		assert.equal(provider.mail?.smtp.host, "smtp.office365.com");
	});

	test("refuses to sign in or refresh, and says the config is why", async () => {
		await assert.rejects(
			provider.signIn.refresh("stored", AccountService.Mail),
			new RefreshTokenError({ kind: "config", code: "client_not_configured" }),
		);
		assert.deepEqual(sent, []);
	});
});

test("a host can put a stand-in in Microsoft's place", async () => {
	const server = { host: "imap.test", port: 143, tls: false, startTls: false };
	const { provider } = microsoftProvider({
		client,
		overrides: {
			tokenEndpoint: "http://127.0.0.1:1234/token",
			imapServer: server,
			smtpServer: server,
		},
	});
	answers = [issued({})];

	await provider.signIn.refresh("stored", AccountService.Mail);

	assert.equal(sent[0].url, "http://127.0.0.1:1234/token");
	assert.deepEqual(provider.mail?.imap, server);
	assert.deepEqual(provider.mail?.smtp, server);
});
