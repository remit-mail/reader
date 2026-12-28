import assert from "node:assert/strict";
import { type AddressInfo, connect, createServer } from "node:net";
import { after, describe, it } from "node:test";
import {
	askSignIn,
	PERMISSIONS,
	PERSON,
	redeem,
	started,
} from "./test-helpers.js";

const MAIL = "https://mail.google.com/";

const signedInFor = async (
	permissions: string[],
	options?: Parameters<typeof started>[0],
) => {
	const google = await started(options);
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

/** An IMAP server that says yes to every line, and keeps what it heard. */
const mailStore = async () => {
	const heard: string[] = [];
	const server = createServer((socket) => {
		socket.write("* OK ready\r\n");
		socket.setEncoding("latin1").on("data", (piece: string) => {
			heard.push(piece);
			const tag = piece.split(" ")[0];
			if (piece.endsWith("}\r\n")) socket.write("+ go on\r\n");
			else if (piece.includes("LOGOUT")) socket.end(`${tag} OK\r\n`);
			else socket.write(`${piece.includes("Subject:") ? "file" : tag} OK\r\n`);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	after(() => server.close());
	const { port } = server.address() as AddressInfo;
	return { heard, store: { host: "127.0.0.1", port, password: "secret" } };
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

	it("leave the mailbox to a mail store, when there is one", async () => {
		const { heard, store } = await mailStore();
		const { google, talk, login } = await signedInFor([MAIL], {
			mailStore: store,
		});

		await talk("smtp", [`AUTH XOAUTH2 ${login()}`, ...SENDING]);
		const [mail] = await google.sentMails();
		assert.ok(mail);
		assert.deepEqual(heard.splice(0), [
			`login LOGIN "${PERSON}" "secret"\r\n`,
			`file APPEND Sent (\\Seen) {${mail.content.length}}\r\n`,
			`${mail.content}\r\n`,
		]);

		const answers = await talk("imap", [
			`a AUTHENTICATE XOAUTH2 ${login()}`,
			"b LOGOUT",
		]);
		assert.match(answers, /a OK[^\n]*\nb OK/);
		assert.deepEqual(heard.splice(0), [
			`login LOGIN "${PERSON}" "secret"\r\n`,
			"b LOGOUT\r\n",
		]);

		await talk("imap", ["a AUTHENTICATE XOAUTH2 bm9ib2R5", "", "b LOGOUT"]);
		assert.deepEqual(heard, []);
	});

	it("say so when they don't cover a command", async () => {
		const { talk, login } = await signedInFor([MAIL]);

		const imap = [`a AUTHENTICATE XOAUTH2 ${login()}`, "b EXPUNGE", "c LOGOUT"];
		assert.match(await talk("imap", imap), /b BAD The stand-in/);
		const smtp = [`AUTH XOAUTH2 ${login()}`, "VRFY you", "QUIT"];
		assert.match(await talk("smtp", smtp), /502 5\.5\.1/);
	});
});
