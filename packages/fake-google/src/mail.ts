import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { ApiError } from "./errors.js";
import type { SignIn } from "./sign-in.js";
import type { MailServers, MailStore, SentMail } from "./types.js";

const MAIL_SCOPES = ["https://mail.google.com/"];
const SENT = "[Gmail]/Sent Mail";
const REFUSED = Buffer.from('{"status":"400"}').toString("base64");

/** One character per byte, so a mail stays as it came. */
const BYTES = "latin1";

const linesOf = async function* (socket: Socket): AsyncGenerator<string> {
	let held = "";
	for await (const piece of socket.setEncoding(BYTES)) {
		const lines = (held + piece).split("\r\n");
		held = lines.pop() ?? "";
		yield* lines;
	}
};

/** The next line that starts like this. */
const lineOf = async (
	lines: AsyncGenerator<string>,
	start: string,
): Promise<string> => {
	for (;;) {
		const { value, done } = await lines.next();
		if (done) throw new Error("The mail store hung up");
		if (value.startsWith(start)) return value;
	}
};

const passOn = async (
	lines: AsyncGenerator<string>,
	say: (line: string) => void,
): Promise<void> => {
	for await (const line of lines) say(line);
};

const headerOf = (content: string, name: string): string | undefined =>
	new RegExp(`^${name}:\\s*(.*)$`, "im")
		.exec(content.split("\r\n\r\n")[0] ?? "")?.[1]
		?.trim();

/**
 * Gmail's IMAP and SMTP server: a login with a token, a mail that goes out, and
 * the copy of it that Gmail files in Sent by itself.
 */
export class Mail {
	readonly sent: SentMail[] = [];
	readonly refusals: (keyof MailServers)[] = [];
	readonly #sockets = new Set<Socket>();
	readonly #servers = {
		imap: this.#serverFor((socket) => this.#imap(socket)),
		smtp: this.#serverFor((socket) => this.#smtp(socket)),
	};

	constructor(
		private readonly signIn: SignIn,
		private readonly store?: MailStore,
	) {}

	addresses(): MailServers {
		const addressOf = (server: keyof MailServers) => ({
			host: "127.0.0.1",
			port: (this.#servers[server].address() as AddressInfo).port,
			tls: false,
			startTls: false,
		});
		return { imap: addressOf("imap"), smtp: addressOf("smtp") };
	}

	async listen(
		host: string,
		ports: Record<keyof MailServers, number>,
	): Promise<void> {
		for (const name of ["imap", "smtp"] as const) {
			await new Promise<void>((resolve, reject) => {
				const server = this.#servers[name].once("error", reject);
				server.listen(ports[name], host, resolve);
			});
		}
	}

	close(): void {
		for (const server of Object.values(this.#servers)) server.close();
		for (const socket of this.#sockets) socket.destroy();
	}

	#serverFor(serve: (socket: Socket) => Promise<void>) {
		return createServer((socket) => {
			this.#sockets.add(socket);
			serve(socket)
				// The other side can cut the line at any moment.
				.catch(() => {})
				.finally(() => {
					this.#sockets.delete(socket);
					socket.destroySoon();
				});
		});
	}

	#takesNoLogin(server: keyof MailServers): boolean {
		const refused = this.refusals.indexOf(server);
		if (refused >= 0) this.refusals.splice(refused, 1);
		return refused >= 0;
	}

	/** The person whose token this is, when it lets them in here. */
	#login(sasl = ""): string | undefined {
		const [user, authorization] = Buffer.from(sasl, "base64")
			.toString()
			.split("\x01")
			.map((field) => field.replace(/^(user|auth)=/, ""));
		try {
			const account = this.signIn.authorized(authorization, MAIL_SCOPES);
			return account === user ? account : undefined;
		} catch (error) {
			if (error instanceof ApiError) return undefined;
			throw error;
		}
	}

	/** A session of this person at the store. */
	async #atStore({ host, port = 143, password }: MailStore, account: string) {
		const socket = connect(port, host);
		this.#sockets.add(socket);
		socket.once("close", () => this.#sockets.delete(socket));
		const answers = linesOf(socket);
		const send = (line: string) => socket.write(`${line}\r\n`, BYTES);
		send(`login LOGIN "${account}" "${password}"`);
		const answer = await lineOf(answers, "login ");
		if (!answer.startsWith("login OK")) throw new Error(answer);
		return { answers, send, hangUp: () => socket.destroySoon() };
	}

	async #fileInStore(
		store: MailStore,
		{ account, content }: SentMail,
	): Promise<void> {
		const { answers, send, hangUp } = await this.#atStore(store, account);
		send(`file APPEND Sent (\\Seen) {${content.length}}`);
		await lineOf(answers, "+");
		send(content);
		const answer = await lineOf(answers, "file ");
		hangUp();
		if (!answer.startsWith("file OK")) throw new Error(answer);
	}

	async #imap(socket: Socket): Promise<void> {
		const say = (line: string) => socket.write(`${line}\r\n`, BYTES);
		const lines = linesOf(socket);
		const takesNoLogin = this.#takesNoLogin("imap");
		let account: string | undefined;
		say("* OK Gimap ready");
		for await (const line of lines) {
			const [, tag, name = "", rest = ""] =
				/^(\S+) (UID \S+|\S+) ?(.*)$/i.exec(line) ?? [];
			const command = name.toUpperCase();
			const done = () => say(`${tag} OK ${command} completed`);
			if (command === "CAPABILITY") {
				say("* CAPABILITY IMAP4rev1 SASL-IR AUTH=XOAUTH2 SPECIAL-USE");
				done();
			} else if (command === "AUTHENTICATE") {
				if (!takesNoLogin) account = this.#login(rest.split(" ")[1]);
				if (account === undefined) {
					say(`+ ${REFUSED}`);
					await lines.next();
					say(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
				} else if (this.store) {
					const store = await this.#atStore(this.store, account);
					done();
					socket.once("close", store.hangUp);
					await Promise.all([
						passOn(lines, store.send),
						passOn(store.answers, say).finally(() => socket.destroySoon()),
					]);
					return;
				} else done();
			} else if (command === "LOGOUT") {
				say("* BYE");
				done();
				return;
			} else if (account === undefined) {
				say(`${tag} BAD Not signed in`);
			} else if (command === "LIST" || command === "LSUB") {
				say(`* ${command} (\\HasNoChildren) "/" "INBOX"`);
				say(`* ${command} (\\HasNoChildren \\Sent) "/" "${SENT}"`);
				done();
			} else if (command === "EXAMINE" && rest.includes(SENT)) {
				say(`* ${this.#sentOf(account).length} EXISTS`);
				say("* FLAGS (\\Seen)");
				say("* OK [UIDVALIDITY 1]");
				say(`${tag} OK [READ-ONLY] ${command} completed`);
			} else if (command === "UID SEARCH" && /Message-ID/i.test(rest)) {
				const wanted = /"?(<[^>]*>)"?$/.exec(rest)?.[1];
				const found = this.#sentOf(account).flatMap(({ content }, index) =>
					headerOf(content, "Message-ID") === wanted ? [index + 1] : [],
				);
				say(["* SEARCH", ...found].join(" "));
				done();
			} else if (command === "UID FETCH" && rest.includes("BODY.PEEK[]")) {
				const uid = Number.parseInt(rest, 10);
				const mail = this.#sentOf(account)[uid - 1];
				const [, from = 0, length = Number.POSITIVE_INFINITY] =
					/<(\d+)\.(\d+)>/.exec(rest)?.map(Number) ?? [];
				if (mail) {
					const piece = mail.content.slice(from, from + length);
					say(
						`* ${uid} FETCH (UID ${uid} RFC822.SIZE ${mail.content.length} BODY[]<${from}> {${piece.length}}\r\n${piece})`,
					);
				}
				done();
			} else say(`${tag} BAD The stand-in doesn't cover ${line}`);
		}
	}

	async #smtp(socket: Socket): Promise<void> {
		const say = (line: string) => socket.write(`${line}\r\n`, BYTES);
		const lines = linesOf(socket);
		const takesNoLogin = this.#takesNoLogin("smtp");
		let account: string | undefined;
		let to: string[] = [];
		say("220 smtp.gmail.com ESMTP");
		for await (const line of lines) {
			const command = line.split(/[ :]/)[0]?.toUpperCase();
			if (command === "EHLO") {
				say("250-smtp.gmail.com at your service");
				say("250-8BITMIME");
				say("250-AUTH XOAUTH2");
				say("250 SMTPUTF8");
			} else if (command === "AUTH") {
				if (!takesNoLogin) account = this.#login(line.split(" ")[2]);
				if (account === undefined) {
					say(`334 ${REFUSED}`);
					await lines.next();
					say("535 5.7.8 Username and Password not accepted");
				} else say("235 2.7.0 Accepted");
			} else if (command === "QUIT") {
				say("221 2.0.0 closing connection");
				return;
			} else if (account === undefined) {
				say("530 5.7.0 Authentication Required");
			} else if (command === "MAIL") {
				to = [];
				say("250 2.1.0 OK");
			} else if (command === "RCPT") {
				to.push(/<(.*?)>/.exec(line)?.[1] ?? "");
				say("250 2.1.5 OK");
			} else if (command === "DATA") {
				say("354 Go ahead");
				const mail: string[] = [];
				for (;;) {
					const { value, done } = await lines.next();
					if (done) return;
					if (value === ".") break;
					mail.push(`${value.replace(/^\./, "")}\r\n`);
				}
				const content = [
					`Return-Path: <${account}>\r\n`,
					"Received: from remit.example by smtp.gmail.com with ESMTPSA\r\n",
					...mail,
				].join("");
				const sent = { account, to, content };
				if (this.store) await this.#fileInStore(this.store, sent);
				this.sent.push(sent);
				say("250 2.0.0 OK");
			} else say(`502 5.5.1 The stand-in doesn't cover ${line}`);
		}
	}

	/** A copy's place in Sent is its number. */
	#sentOf(account: string): SentMail[] {
		return this.sent.filter((mail) => mail.account === account);
	}
}
