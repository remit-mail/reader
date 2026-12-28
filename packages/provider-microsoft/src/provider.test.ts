import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { AccountService } from "@remit/domain-enums";
import {
	RefreshTokenError,
	type SignInClient,
} from "@remit/mail-oauth-service";
import { microsoftPlugin } from "./index.js";

const IMAP = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP = "https://outlook.office.com/SMTP.Send";
const CALENDAR = "https://graph.microsoft.com/Calendars.ReadWrite";
const SESSION = "offline_access openid profile email";

const client: SignInClient = {
	clientId: "client-id",
	clientSecret: "client-secret",
	redirectUri: "https://mail.example.com/callback",
	services: [AccountService.Mail],
};
const { signIn } = microsoftPlugin.connect(client);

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
	test("is asked for the mail", () => {
		const url = new URL(
			signIn.authorizationUrl({
				state: "signed-state",
				services: [AccountService.Mail],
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
			scope: `${IMAP} ${SMTP} ${SESSION}`,
			redirect_uri: client.redirectUri,
			state: "signed-state",
			login_hint: "person@example.com",
		});
	});

	test("asks who signs in when remit doesn't know", () => {
		const { searchParams } = new URL(
			signIn.authorizationUrl({
				state: "signed-state",
				services: [AccountService.Mail],
			}),
		);

		assert.equal(searchParams.get("prompt"), "select_account");
		assert.equal(searchParams.has("login_hint"), false);
	});
});

describe("redeeming a code at Microsoft", () => {
	test("tells who signed in, and what they gave", async () => {
		answers = [
			issued({
				refresh_token: "first",
				id_token: idToken({
					tid: "tenant",
					oid: "person-1",
					email: "person@example.com",
				}),
				scope: `${IMAP} ${SMTP} openid`,
			}),
		];

		const grant = await signIn.redeem("code", client.services);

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
			],
		);
		assert.deepEqual(grant, {
			providerAccountId: "tenant/person-1",
			email: "person@example.com",
			refreshToken: "first",
			grantedScopes: [IMAP, SMTP],
		});
	});

	test("asks a token for one service at a time", async () => {
		answers = [
			issued({
				refresh_token: "first",
				id_token: idToken({ tid: "tenant", oid: "person-1" }),
				scope: `${IMAP} ${SMTP}`,
			}),
			issued({ refresh_token: "second", scope: CALENDAR }),
		];

		const grant = await signIn.redeem("code", [
			AccountService.Mail,
			AccountService.Calendar,
		]);

		assert.deepEqual(
			sent.map(({ form }) => [form.code ?? form.refresh_token, form.scope]),
			[
				["code", `${IMAP} ${SMTP} ${SESSION}`],
				["first", `${CALENDAR} offline_access`],
			],
		);
		assert.equal(grant.refreshToken, "second");
		assert.deepEqual(signIn.servicesGranted(grant.grantedScopes), [
			AccountService.Mail,
			AccountService.Calendar,
		]);
	});

	for (const [name, claims, email] of [
		[
			"the email, when the user name is another one",
			{ email: "a@example.com", preferred_username: "ada" },
			"a@example.com",
		],
		[
			"the user name, when there is no email",
			{ preferred_username: "b@example.com" },
			"b@example.com",
		],
		["nothing", {}, ""],
	] as const) {
		test(`reads the address from ${name}`, async () => {
			answers = [
				issued({
					id_token: idToken({ tid: "tenant", oid: "person-1", ...claims }),
				}),
			];

			assert.equal((await signIn.redeem("code", client.services)).email, email);
		});
	}

	test("sends the mail of a personal account over Outlook.com's own server", async () => {
		answers = [
			issued({
				id_token: idToken({
					oid: "person-1",
					tid: "9188040d-6c67-4c5b-b112-36a304b66dad",
				}),
			}),
		];

		const { smtp } = await signIn.redeem("code", client.services);

		assert.deepEqual(smtp, {
			host: "smtp-mail.outlook.com",
			port: 587,
			tls: false,
			startTls: true,
		});
	});

	test("goes no further when Microsoft doesn't say who it is", async () => {
		answers = [
			issued({
				id_token: idToken({ tid: "tenant", email: "person@example.com" }),
			}),
		];

		await assert.rejects(
			signIn.redeem("code", client.services),
			new RefreshTokenError({ kind: "transient", code: "no_account_id" }),
		);
	});
});

describe("refreshing a token at Microsoft", () => {
	test("asks for the same permissions", async () => {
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
					scope: `${IMAP} ${SMTP} offline_access`,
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
		[400, { error: "interaction_required" }, "reauth-required"],
		[400, { error: "invalid_scope", error_codes: [70011] }, "config"],
		[401, { error: "invalid_client" }, "config"],
		[429, { error: "too_many_requests" }, "transient"],
		[400, { error: "some_error", error_codes: [70008] }, "transient"],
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
	const provider = microsoftPlugin.connect(undefined);

	test("still knows its permissions, addresses and mail servers", () => {
		const { servicesGranted } = provider.signIn;
		assert.deepEqual(servicesGranted([IMAP.toLowerCase(), SMTP]), [
			AccountService.Mail,
		]);
		assert.deepEqual(servicesGranted([IMAP]), []);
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
	const page = "http://127.0.0.1:1234/authorize";
	const server = { host: "imap.test", port: 143, tls: false, startTls: false };
	const provider = microsoftPlugin.connect(client, {
		authorizationEndpoint: page,
		tokenEndpoint: "http://127.0.0.1:1234/token",
		imapServer: server,
		smtpServer: server,
	});
	answers = [issued({})];

	await provider.signIn.refresh("stored", AccountService.Mail);

	assert.equal(sent[0].url, "http://127.0.0.1:1234/token");
	assert.ok(
		provider.signIn
			.authorizationUrl({ state: "state", services: client.services })
			.startsWith(`${page}?`),
	);
	assert.deepEqual(provider.mail?.imap, server);
	assert.deepEqual(provider.mail?.smtp, server);
});
