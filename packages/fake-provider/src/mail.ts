import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { SignIn } from "./sign-in.js";
import type { MailServers, MailStore, SentMail } from "./types.js";

export interface Refusal {
	/** What the server says first, before the client gives up. */
	challenge?: string;
	/** Without its tag, for IMAP. */
	answer: string;
}

/** What differs between the mail servers of providers. */
export interface MailDialect {
	greetings: Record<keyof MailServers, string>;
	/** The answer to a login that is good. */
	welcome: string;
	/** The permission a token needs for each server. */
	scopes: Record<keyof MailServers, string>;
	/** The answer to a token that lets nobody in. */
	refusals: Record<keyof MailServers, Refusal>;
	sentFolder: string;
	/** Finds nothing on a search for a header, as if no mail has it. */
	ignoresHeaderSearch?: boolean;
	/** Why the server doesn't let this person in, whose token is good. */
	refuses?(account: string, server: keyof MailServers): Refusal | undefined;
	/** The answer to a mail that this person may not send. */
	refusesMail?(account: string, sender: string): string | undefined;
	/** A mail as the server files it in Sent. */
	copyOf(account: string, content: string): string;
	/** Without this it always files one. */
	filesCopy?(account: string): boolean;
}

interface FiledMail extends SentMail {
	at: number;
}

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

const headerOf = (content: string, name: string): string =>
	new RegExp(`^${name}:\\s*(.*)$`, "im")
		.exec(content.split("\r\n\r\n")[0] ?? "")?.[1]
		?.trim() ?? "";

const quoted = (value: string): string =>
	`"${value.replace(/["\\]/g, "\\$&")}"`;

/** `01-Dec-2026 12:00:00 +0000`, as IMAP writes the time a mail came in. */
const imapTime = (time: number): string => {
	const [, day, month, year, clock] = new Date(time).toUTCString().split(" ");
	return `${day}-${month}-${year} ${clock} +0000`;
};

/**
 * A provider's IMAP and SMTP server: a login with a token, a mail that goes out,
 * and the copy of it that the provider files in Sent by itself.
 */
export class Mail {
	readonly sent: SentMail[] = [];
	readonly refusals: (keyof MailServers)[] = [];
	/** A copy's place in Sent is its number. */
	readonly #filed: FiledMail[] = [];
	readonly #sockets = new Set<Socket>();
	/** The IMAP connections of the people who are signed in. */
	readonly #sessions = new Map<Socket, string>();
	readonly #servers = {
		imap: this.#serverFor((socket) => this.#imap(socket)),
		smtp: this.#serverFor((socket) => this.#smtp(socket)),
	};

	constructor(
		private readonly signIn: SignIn,
		private readonly dialect: MailDialect,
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

	hangUp(account: string): void {
		for (const [socket, signedIn] of this.#sessions) {
			if (signedIn === account) socket.destroy();
		}
	}

	#serverFor(serve: (socket: Socket) => Promise<void>) {
		return createServer((socket) => {
			this.#sockets.add(socket);
			serve(socket)
				// The other side can cut the line at any moment.
				.catch(() => {})
				.finally(() => {
					this.#sockets.delete(socket);
					this.#sessions.delete(socket);
					socket.destroySoon();
				});
		});
	}

	#takesNoLogin(server: keyof MailServers): boolean {
		const refused = this.refusals.indexOf(server);
		if (refused >= 0) this.refusals.splice(refused, 1);
		return refused >= 0;
	}

	/** The person whose token this is, or why it lets nobody in here. */
	#login(server: keyof MailServers, sasl = ""): string | Refusal {
		const [user, authorization] = Buffer.from(sasl, "base64")
			.toString()
			.split("\x01")
			.map((field) => field.replace(/^(user|auth)=/, ""));
		const { scopes, refusals, refuses } = this.dialect;
		const grant = this.signIn.grantOf(authorization);
		const isIn =
			grant?.account.email === user && grant?.scopes.includes(scopes[server]);
		return isIn && user !== undefined
			? (refuses?.(user, server) ?? user)
			: refusals[server];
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
		const { greetings, refusals, sentFolder } = this.dialect;
		say(`* OK ${greetings.imap}`);
		for await (const line of lines) {
			const [, tag, name = "", rest = ""] =
				/^(\S+) (UID \S+|\S+) ?(.*)$/i.exec(line) ?? [];
			const command = name.toUpperCase();
			const done = () => say(`${tag} OK ${command} completed`);
			if (command === "CAPABILITY") {
				say("* CAPABILITY IMAP4rev1 SASL-IR AUTH=XOAUTH2 SPECIAL-USE");
				done();
			} else if (command === "AUTHENTICATE") {
				const login = takesNoLogin
					? refusals.imap
					: this.#login("imap", rest.split(" ")[1]);
				if (typeof login === "object") {
					if (login.challenge) {
						say(`+ ${login.challenge}`);
						await lines.next();
					}
					say(`${tag} NO ${login.answer}`);
					continue;
				}
				account = login;
				this.#sessions.set(socket, account);
				if (this.store) {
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
				say(`* ${command} (\\HasNoChildren \\Sent) "/" "${sentFolder}"`);
				done();
			} else if (command === "EXAMINE" && rest.includes(sentFolder)) {
				say(`* ${this.#sentOf(account).length} EXISTS`);
				say("* FLAGS (\\Seen)");
				say("* OK [UIDVALIDITY 1]");
				say(`${tag} OK [READ-ONLY] ${command} completed`);
			} else if (command === "UID SEARCH" && /^(HEADER|SINCE) /.test(rest)) {
				const [key, field = "", wanted] = rest.replaceAll('"', "").split(" ");
				const isFound = (mail: FiledMail): boolean =>
					key === "SINCE"
						? mail.at >= Date.parse(`${field} UTC`)
						: !this.dialect.ignoresHeaderSearch &&
							headerOf(mail.content, field) === wanted;
				const found = this.#sentOf(account).flatMap((mail, index) =>
					isFound(mail) ? [index + 1] : [],
				);
				say(["* SEARCH", ...found].join(" "));
				done();
			} else if (command === "UID FETCH" && rest.includes("ENVELOPE")) {
				const mails = this.#sentOf(account);
				for (const uid of (rest.split(" ")[0] ?? "").split(",").map(Number)) {
					const mail = mails[uid - 1];
					if (!mail) continue;
					const field = (name: string) => quoted(headerOf(mail.content, name));
					say(
						`* ${uid} FETCH (UID ${uid} RFC822.SIZE ${mail.content.length} INTERNALDATE "${imapTime(mail.at)}" ENVELOPE (${field("Date")} ${field("Subject")} NIL NIL NIL NIL NIL NIL NIL ${field("Message-ID")}))`,
					);
				}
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
		let sender = "";
		let to: string[] = [];
		const { greetings, refusals, welcome } = this.dialect;
		say(`220 ${greetings.smtp}`);
		for await (const line of lines) {
			const command = line.split(/[ :]/)[0]?.toUpperCase();
			if (command === "EHLO") {
				say(`250-${greetings.smtp}`);
				say("250-8BITMIME");
				say("250-AUTH XOAUTH2");
				say("250 SMTPUTF8");
			} else if (command === "AUTH") {
				const login = takesNoLogin
					? refusals.smtp
					: this.#login("smtp", line.split(" ")[2]);
				if (typeof login === "object") {
					if (login.challenge) {
						say(`334 ${login.challenge}`);
						await lines.next();
					}
					say(login.answer);
					continue;
				}
				account = login;
				say(welcome);
			} else if (command === "QUIT") {
				say("221 2.0.0 closing connection");
				return;
			} else if (account === undefined) {
				say("530 5.7.0 Authentication Required");
			} else if (command === "MAIL") {
				to = [];
				sender = /<(.*?)>/.exec(line)?.[1] ?? "";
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
				const refusal = this.dialect.refusesMail?.(account, sender);
				if (refusal) {
					say(refusal);
					continue;
				}
				const content = this.dialect.copyOf(account, mail.join(""));
				const sent = { account, to, content };
				if (this.dialect.filesCopy?.(account) ?? true) {
					if (this.store) await this.#fileInStore(this.store, sent);
					this.#filed.push({ ...sent, at: this.signIn.now() });
				}
				this.sent.push(sent);
				say("250 2.0.0 OK");
			} else say(`502 5.5.1 The stand-in doesn't cover ${line}`);
		}
	}

	#sentOf(account: string): FiledMail[] {
		return this.#filed.filter((mail) => mail.account === account);
	}
}
