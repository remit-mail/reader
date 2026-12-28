import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { talkTo, xoauth2 } from "@remit/fake-provider/test-helpers/talk";
import { type MicrosoftAccount, startFakeMicrosoft } from "./index.js";

const PERSON = "ada@example.com";
const CALLBACK = "https://remit.example/callback";
const IMAP = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP = "https://outlook.office.com/SMTP.Send";
const CALENDAR = "https://graph.microsoft.com/Calendars.ReadWrite";
const IDENTITY = "openid email profile offline_access";
const MAIL = `${IMAP} ${SMTP} ${IDENTITY}`;
const DAY = 24 * 60 * 60;

const started = async (account: Partial<MicrosoftAccount> = {}) => {
	const microsoft = await startFakeMicrosoft();
	after(() => microsoft.close());
	await microsoft.addAccount({ email: PERSON, id: "ada", ...account });

	const authorize = async (parameters: Record<string, string> = {}) => {
		const query = new URLSearchParams({
			client_id: microsoft.client.id,
			redirect_uri: CALLBACK,
			response_type: "code",
			scope: MAIL,
			state: "signed",
			...parameters,
		});
		return fetch(`${microsoft.origin}/common/oauth2/v2.0/authorize?${query}`, {
			redirect: "manual",
		});
	};
	const signIn = async (scope = MAIL) => {
		const page = await authorize({ scope });
		return new URL(page.headers.get("location") ?? "").searchParams;
	};
	const token = async (form: Record<string, string>) => {
		const response = await fetch(
			`${microsoft.origin}/common/oauth2/v2.0/token`,
			{
				method: "POST",
				body: new URLSearchParams({
					client_id: microsoft.client.id,
					client_secret: microsoft.client.secret,
					redirect_uri: CALLBACK,
					scope: MAIL,
					...form,
				}),
			},
		);
		const body = (await response.json()) as Record<string, string> & {
			error_codes?: number[];
		};
		return { status: response.status, body };
	};
	const redeem = async (scope = MAIL, code?: string | null) =>
		token({
			grant_type: "authorization_code",
			code: code ?? (await signIn(scope)).get("code") ?? "",
			scope,
		});
	const refresh = (refreshToken = "", scope = MAIL) =>
		token({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			scope,
		});
	return { microsoft, authorize, signIn, token, redeem, refresh };
};

const claimsOf = (idToken = "") =>
	JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString());

const refusalOf = ({
	status,
	body,
}: Awaited<ReturnType<Awaited<ReturnType<typeof started>>["token"]>>) => [
	status,
	body.error,
	...(body.error_codes ?? []),
];

describe("Microsoft's sign-in", () => {
	it("gives a code, and tokens for it once and within a minute", async () => {
		const { microsoft, signIn, redeem } = await started();
		const back = await signIn();
		assert.equal(back.get("state"), "signed");

		const { status, body } = await redeem(MAIL, back.get("code"));

		assert.equal(status, 200);
		assert.equal(body.scope, `${IMAP} ${SMTP}`);
		assert.ok(body.refresh_token);
		const { oid, email, preferred_username, aud } = claimsOf(body.id_token);
		assert.deepEqual(
			{ oid, email, preferred_username, aud },
			{
				oid: "ada",
				email: PERSON,
				preferred_username: PERSON,
				aud: microsoft.client.id,
			},
		);
		const invalid = [400, "invalid_grant", 70000];
		assert.deepEqual(refusalOf(await redeem(MAIL, back.get("code"))), invalid);
		const late = (await signIn()).get("code");
		await microsoft.passTime(61);
		assert.deepEqual(refusalOf(await redeem(MAIL, late)), invalid);
	});

	it("says no more of the person than what was asked for", async () => {
		const { redeem } = await started({ isPersonal: true });

		const { body } = await redeem(`${IMAP} openid`);

		assert.equal(body.refresh_token, undefined);
		const { oid, email, preferred_username, tid } = claimsOf(body.id_token);
		assert.deepEqual(
			[oid, email, preferred_username, tid],
			[undefined, undefined, undefined, "9188040d-6c67-4c5b-b112-36a304b66dad"],
		);
	});

	it("gives one token per API, for one sign-in", async () => {
		const { signIn, redeem, refresh } = await started();
		const both = `${MAIL} ${CALENDAR}`;
		const code = (await signIn(both)).get("code");

		assert.deepEqual(refusalOf(await redeem(both, code)), [
			400,
			"invalid_request",
			28000,
		]);
		const { body } = await redeem(MAIL, code);
		assert.equal(body.scope, `${IMAP} ${SMTP}`);

		const calendar = await refresh(body.refresh_token, CALENDAR);
		assert.equal(calendar.body.scope, CALENDAR);
		const first = await refresh(body.refresh_token, `${CALENDAR} ${IMAP}`);
		assert.equal(first.body.scope, CALENDAR);
	});

	it("refuses an API that the person never gave", async () => {
		const { redeem, refresh } = await started();
		const { body } = await redeem();

		assert.deepEqual(refusalOf(await refresh(body.refresh_token, CALENDAR)), [
			400,
			"invalid_grant",
			65001,
		]);
	});

	it("replaces the refresh token at every use, and each one lasts 90 days", async () => {
		const { microsoft, redeem, refresh } = await started();
		const first = (await redeem()).body.refresh_token;
		await microsoft.passTime(80 * DAY);
		const second = (await refresh(first)).body.refresh_token;
		assert.notEqual(second, first);
		assert.equal((await refresh(first)).status, 200);

		await microsoft.passTime(80 * DAY);

		assert.deepEqual(refusalOf(await refresh(first)), [
			400,
			"invalid_grant",
			700082,
		]);
		assert.equal((await refresh(second)).status, 200);
	});

	it("ends when Microsoft ends it", async () => {
		const { microsoft, redeem, refresh } = await started();
		const { body } = await redeem();

		await microsoft.endSignIn(PERSON);

		assert.deepEqual(refusalOf(await refresh(body.refresh_token)), [
			400,
			"invalid_grant",
			70008,
		]);
	});

	it("comes back without a code when the person says no", async () => {
		const { microsoft, signIn } = await started();
		await microsoft.nextSignIn({ refuse: true });

		const back = await signIn();

		assert.equal(back.get("error"), "access_denied");
		assert.equal(back.get("state"), "signed");
		assert.equal(back.get("code"), null);
	});

	it("refuses what the client got wrong", async () => {
		const { microsoft, authorize, signIn, token } = await started();
		const code = (await signIn()).get("code") ?? "";
		const redeeming = { grant_type: "authorization_code", code };

		for (const [form, ...refusal] of [
			[{ client_id: "other" }, 400, "unauthorized_client", 700016],
			[{ client_secret: "wrong" }, 401, "invalid_client", 7000215],
			[{ grant_type: "password" }, 400, "unsupported_grant_type", 70003],
			[{ redirect_uri: "https://a.example" }, 400, "invalid_grant", 50011],
			[{ scope: "https://a.example/Mail" }, 400, "invalid_scope", 70011],
		] as const) {
			assert.deepEqual(
				refusalOf(await token({ ...redeeming, ...form })),
				refusal,
			);
		}
		for (const [parameters, status] of [
			[{ client_id: "other" }, 400],
			[{ response_type: "token" }, 400],
			[{ prompt: "none" }, 501],
			[{ access_type: "offline" }, 501],
			[{ scope: "" }, 501],
		] as const) {
			assert.equal((await authorize(parameters)).status, status);
		}
		assert.equal((await fetch(`${microsoft.origin}/v1.0/me`)).status, 501);
		await microsoft.failNext({ with: { status: 503, reason: "busy" } });
		assert.deepEqual(refusalOf(await token({})), [503, "busy", 0]);
	});
});

const SENDING = [
	`MAIL FROM:<${PERSON}>`,
	"RCPT TO:<guest@example.org>",
	"DATA",
	"Message-ID: <one@example.com>",
	"Date: Mon, 28 Dec 2026 12:00:00 +0000",
	'Subject: A "quoted" word',
	"",
	"Hi",
	".",
	"QUIT",
];

describe("Microsoft's mail servers", () => {
	const signedIn = async (scope = MAIL) => {
		const { microsoft, redeem } = await started();
		const { body } = await redeem(scope);
		const servers = await microsoft.mailServers();
		const login = xoauth2(PERSON, body.access_token);
		return {
			microsoft,
			imap: (...said: string[]) =>
				talkTo(servers.imap, [
					`a AUTHENTICATE XOAUTH2 ${login}`,
					...said,
					"z LOGOUT",
				]),
			smtp: (...said: string[]) =>
				talkTo(servers.smtp, ["EHLO me", `AUTH XOAUTH2 ${login}`, ...said]),
		};
	};

	it("send a mail, and file one copy under an id of Microsoft's own", async () => {
		const { microsoft, imap, smtp } = await signedIn();

		assert.match(
			await smtp(...SENDING),
			/235 2\.7\.0 Auth[\s\S]*250 2\.0\.0 OK/,
		);

		const [mail, ...more] = await microsoft.sentMails();
		assert.deepEqual(more, []);
		assert.deepEqual(mail?.to, ["guest@example.org"]);
		const [, id] =
			/^Message-ID: (<\S+\.PROD\.OUTLOOK\.COM>)\r$/m.exec(mail.content) ?? [];
		assert.ok(id);
		assert.match(
			mail.content,
			/^X-Microsoft-Original-Message-ID: <one@example\.com>\r$/m,
		);
		const heard = await imap(
			'b LIST "" "*"',
			'c EXAMINE "Sent Items"',
			"d UID SEARCH SINCE 1-Jan-2020",
			`e UID SEARCH HEADER Message-ID "${id}"`,
			"f UID FETCH 1,2 (UID INTERNALDATE ENVELOPE)",
			"g UID FETCH 1 (UID BODY.PEEK[])",
		);
		assert.match(heard, /\\Sent\) "\/" "Sent Items"/);
		assert.match(heard, /\* SEARCH 1\r\nd OK/);
		assert.match(heard, /\* SEARCH\r\ne OK/);
		assert.ok(
			heard.includes(
				`ENVELOPE ("Mon, 28 Dec 2026 12:00:00 +0000" "A \\"quoted\\" word" NIL NIL NIL NIL NIL NIL NIL "${id}"))\r\nf OK`,
			),
		);
		assert.ok(heard.includes(mail.content));
	});

	it("file no copy when an administrator switched that off", async () => {
		const { microsoft, imap, smtp } = await signedIn();
		const search = ['b EXAMINE "Sent Items"', "c UID SEARCH SINCE 1-Jan-2020"];
		await microsoft.saveSentCopies(PERSON, false);
		await smtp(...SENDING);
		assert.match(await imap(...search), /\* SEARCH\r\nc OK/);

		await microsoft.saveSentCopies(PERSON, true);
		await smtp(...SENDING);

		assert.match(await imap(...search), /\* SEARCH 1\r\nc OK/);
		assert.equal((await microsoft.sentMails()).length, 2);
	});

	it("take a token only for what it is for", async () => {
		const forImap = await signedIn(`${IMAP} openid`);

		assert.match(await forImap.imap(), /a OK/);
		assert.match(
			await forImap.smtp("QUIT"),
			/535 5\.7\.3 Authentication unsuccessful/,
		);
		const forSmtp = await signedIn(`${SMTP} openid`);
		assert.match(await forSmtp.imap(), /a NO AUTHENTICATE failed\./);
	});

	it("let nobody in at a server that is switched off", async () => {
		const { microsoft, imap, smtp } = await signedIn();
		await microsoft.switchServer(PERSON, "imap", false);
		await microsoft.switchServer(PERSON, "smtp", false);
		assert.match(await imap(), /a NO AUTHENTICATE failed\./);
		assert.match(await smtp("QUIT"), /535 5\.7\.139/);

		await microsoft.switchServer(PERSON, "imap", true);

		assert.match(await imap(), /a OK/);
	});

	it("send nothing as somebody else", async () => {
		const { microsoft, smtp } = await signedIn();

		const heard = await smtp(
			"MAIL FROM:<other@example.com>",
			...SENDING.slice(1),
		);

		assert.match(heard, /5\.7\.60/);
		assert.deepEqual(await microsoft.sentMails(), []);
	});
});
