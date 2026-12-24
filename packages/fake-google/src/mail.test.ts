import assert from "node:assert/strict";
import { connect } from "node:net";
import { describe, it } from "node:test";
import {
	askSignIn,
	PERMISSIONS,
	PERSON,
	redeem,
	started,
} from "./test-helpers.js";

const MAIL = "https://mail.google.com/";

const signedInFor = async (permissions: string[]) => {
	const google = await started();
	await google.addAccount({ email: PERSON });
	const back = await askSignIn(google, { scope: permissions.join(" ") });
	const { body } = await redeem(google, back.get("code"));
	const servers = await google.mailServers();
	/** Says everything at once, and answers all that the server said. */
	const talk = (server: "imap" | "smtp", said: string[]): Promise<string> =>
		new Promise((resolve, reject) => {
			let heard = "";
			connect(servers[server].port, "127.0.0.1")
				.setEncoding("latin1")
				.on("data", (piece) => {
					heard += piece;
				})
				.on("error", reject)
				.on("close", () => resolve(heard))
				.write(`${said.join("\r\n")}\r\n`, "latin1");
		});
	const login = (user = PERSON) =>
		Buffer.from(
			`user=${user}\x01auth=Bearer ${body.access_token}\x01\x01`,
		).toString("base64");
	return { google, talk, login };
};

const SENDING = [
	"MAIL FROM:<ada@example.com>",
	"RCPT TO:<guest@example.org>",
	"DATA",
	"Message-ID: <one@example.com>",
	"Subject: caf\xe9",
	"",
	"..a line with a dot",
	".",
	"QUIT",
];

describe("Gmail's servers", () => {
	it("send a mail, and file one copy of it in Sent", async () => {
		const { google, talk, login } = await signedInFor([...PERMISSIONS, MAIL]);

		await talk("smtp", ["EHLO me", `AUTH XOAUTH2 ${login()}`, ...SENDING]);

		const [mail, ...more] = await google.sentMails();
		assert.deepEqual(more, []);
		assert.deepEqual(mail?.to, ["guest@example.org"]);
		assert.ok(
			mail?.content.endsWith(
				"\r\nMessage-ID: <one@example.com>\r\nSubject: caf\xe9\r\n\r\n.a line with a dot\r\n",
			),
		);
		const search = (id: string) => `UID SEARCH HEADER Message-ID "<${id}>"`;
		const heard = await talk("imap", [
			"a CAPABILITY",
			`b AUTHENTICATE XOAUTH2 ${login()}`,
			'c LIST "" "*"',
			'd EXAMINE "[Gmail]/Sent Mail"',
			`e ${search("one@example.com")}`,
			`f ${search("two@example.com")}`,
			"g UID FETCH 1 (UID BODY.PEEK[]<0.12>)",
			"h UID FETCH 1 (UID BODY.PEEK[])",
			"i UID FETCH 2 (UID BODY.PEEK[])",
			"j LOGOUT",
		]);
		assert.match(heard, /\\Sent\) "\/" "\[Gmail\]\/Sent Mail"/);
		assert.match(heard, /\* SEARCH 1\r\ne OK[^\n]*\n\* SEARCH\r\nf OK/);
		assert.match(heard, /BODY\[\]<0> \{12\}\r\nReturn-Path:\)\r\ng OK/);
		assert.ok(heard.includes(mail.content));
		assert.match(heard, /h OK[^\n]*\ni OK/);
	});

	it("let nobody in without the permission, as somebody else, or after a refusal", async () => {
		const withMail = await signedInFor([MAIL]);
		const withoutMail = await signedInFor(PERMISSIONS);
		await withMail.google.refuseNextLogin("imap");
		await withMail.google.refuseNextLogin("smtp");

		for (const { talk, login } of [
			{ talk: withoutMail.talk, login: withoutMail.login() },
			{ talk: withMail.talk, login: withMail.login() },
			{ talk: withMail.talk, login: withMail.login("other@example.com") },
		]) {
			assert.match(
				await talk("imap", [`a AUTHENTICATE XOAUTH2 ${login}`, "", "b LOGOUT"]),
				/a NO \[AUTHENTICATIONFAILED\]/,
			);
			assert.match(
				await talk("smtp", [`AUTH XOAUTH2 ${login}`, "", "QUIT"]),
				/535 5\.7\.8/,
			);
		}
		assert.match(
			await withMail.talk("imap", ['a LIST "" "*"', "b LOGOUT"]),
			/a BAD Not signed in/,
		);
		assert.match(
			await withMail.talk("smtp", [...SENDING.slice(0, 1), "QUIT"]),
			/530 5\.7\.0/,
		);
	});

	it("say so when they don't cover a command", async () => {
		const { talk, login } = await signedInFor([MAIL]);

		const imap = [`a AUTHENTICATE XOAUTH2 ${login()}`, "b EXPUNGE", "c LOGOUT"];
		assert.match(await talk("imap", imap), /b BAD The stand-in/);
		const smtp = [`AUTH XOAUTH2 ${login()}`, "VRFY you", "QUIT"];
		assert.match(await talk("smtp", smtp), /502 5\.5\.1/);
	});
});
