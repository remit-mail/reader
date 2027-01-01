import { Readable } from "node:stream";
import type { TestResult } from "@remit/data-ports";
import nodemailer from "nodemailer";
import addressparser from "nodemailer/lib/addressparser";
import MimeNode, { type MimeNodeEnvelope } from "nodemailer/lib/mime-node";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import type { SMTPTransportGetSocket } from "nodemailer/lib/smtp-transport";
import XOAuth2 from "nodemailer/lib/xoauth2";
import { type MailMessage, toNodemailerOptions } from "./message-builder.js";

/**
 * Discriminated union of SMTP authentication credentials.
 *
 * Mirrors MailCredentials in remit-mailbox-service. Defined here to avoid a
 * cross-package dependency — smtp-service does not depend on mailbox-service.
 */
export type SmtpCredentials =
	| { kind: "password"; password: string }
	| { kind: "accessToken"; accessToken: string };

/**
 * Classification of SMTP connection / send errors.
 */
export type SmtpErrorKind = "auth" | "network";

/**
 * Typed error for SMTP authentication and network failures.
 *
 * IMPORTANT: access tokens must NEVER appear in error messages.
 */
export class SmtpConnectionError extends Error {
	readonly kind: SmtpErrorKind;
	/** The whole message, end-of-data included, was handed over before it failed. */
	readonly afterData: boolean;

	constructor(
		kind: SmtpErrorKind,
		message: string,
		cause?: unknown,
		afterData = false,
	) {
		super(message, { cause });
		this.name = "SmtpConnectionError";
		this.kind = kind;
		this.afterData = afterData;
	}

	/** The server's own words, when it gave any. */
	get response(): string | undefined {
		return (this.cause as SmtpFailure | undefined)?.response?.trim();
	}
}

/** The server doesn't have the STARTTLS that the account needs. Asking again gets the same answer. */
export class StartTlsMissingError extends SmtpConnectionError {
	constructor(cause: unknown) {
		super(
			"network",
			"The outgoing mail server doesn't offer STARTTLS, so this account did not sign in. Choose another security for that server in Settings → Accounts, such as TLS, and check its port too.",
			cause,
		);
	}
}

/** An address is wrong or refused, so the message went to nobody. Its text is for the sender. */
export class SentToNobodyError extends Error {}

export type SmtpGetSocket = SMTPTransportGetSocket;

export interface SmtpServerConfig {
	host: string;
	port: number;
	secure: boolean; // true for TLS (465), false for STARTTLS (587)
	/** Without `secure`: never sign in before STARTTLS has encrypted the connection. */
	startTls: boolean;
	credentials: SmtpCredentials;
	user: string;
	tls?: {
		rejectUnauthorized?: boolean; // false to accept self-signed certs (testing only)
	};
	connectionTimeout?: number; // milliseconds, default 30000
}

export const directSmtpSocket: SmtpGetSocket = (_request, callback) => {
	queueMicrotask(() => callback(null, false));
};

export interface SmtpConfig extends SmtpServerConfig {
	getSocket: SmtpGetSocket;
}

export interface SendResult {
	success: boolean;
	messageId?: string | undefined;
	response?: string | undefined;
	error?: Error | undefined;
	smtpCode?: number | undefined;
	isTransient: boolean;
}

/**
 * What nodemailer logs in with.
 * IMPORTANT: never include accessToken values in error messages.
 */
const loginOf = (
	{ user, credentials }: SmtpConfig,
	connection: SMTPConnection,
) =>
	credentials.kind === "password"
		? { credentials: { user, pass: credentials.password } }
		: {
				oauth2: new XOAuth2({
					user,
					accessToken: credentials.accessToken,
					// Asked for another token when the server didn't take this one. There is
					// none, so a refusal stands, in the server's own words.
					provisionCallback: (_user, _renew, done) => {
						const response = connection.lastServerResponse || "";
						const refusal = Object.assign(new Error("Invalid login"), {
							response,
							responseCode: Number.parseInt(response, 10),
						});
						done(
							refusal.responseCode >= 500 ? refusal : null,
							credentials.accessToken,
							0,
						);
					},
				}),
			};

type SmtpFailure = Error & {
	responseCode?: number;
	code?: string;
	command?: string;
	response?: string;
	originalCode?: string;
};

/**
 * nodemailer's own codes for a connection that failed. It moves the system
 * code (`ECONNRESET`, `ECONNREFUSED`) to `originalCode`.
 */
const NETWORK_ERROR_CODES = new Set([
	"ECONNECTION",
	"ESOCKET",
	"ETIMEDOUT",
	"EDNS",
	"ETLS",
]);

const VERIFY_TIMEOUT_MS = 12_000;

/** For a login as a whole. Nothing of a message has left by then. */
const LOGIN_TIMEOUT_MS = 120_000;

/** For one answer of the server during a send. */
const ANSWER_TIMEOUT_MS = 300_000;

/** Runs one step of nodemailer. A step that fails lets nothing more go out. */
const step = <T>(
	connection: SMTPConnection,
	run: (done: (error?: Error | null, result?: T) => void) => void,
): Promise<T | undefined> =>
	new Promise((resolve, reject) => {
		run((error, result) => {
			if (!error) return resolve(result);
			connection.close();
			reject(error);
		});
	});

/**
 * Logs in and runs `work` over that connection, which is closed when this settles.
 *
 * It always settles: with what `work` gives, with the first failure, when the
 * connection ends, or when its time is over. `allow` adds to that time. The
 * socket's own timeout alone doesn't end every connection.
 */
const withLogin = async <T>(
	config: SmtpConfig,
	socketTimeout: number,
	work: (connection: SMTPConnection, allow: (ms: number) => void) => Promise<T>,
): Promise<T> => {
	const timeout = config.connectionTimeout ?? 30_000;
	const options = {
		host: config.host,
		port: config.port,
		secure: config.secure,
		// False still switches to encryption when the server offers it.
		requireTLS: !config.secure && config.startTls,
		tls: config.tls,
		connectionTimeout: timeout,
		greetingTimeout: timeout,
		socketTimeout,
	};
	const opened = await new Promise<object | false | undefined>(
		(resolve, reject) => {
			config.getSocket(options, (error, socketOptions) =>
				error ? reject(error) : resolve(socketOptions),
			);
		},
	);
	const connection = new SMTPConnection({ ...options, ...opened });

	let end: (error: Error) => void = () => {};
	const ended = new Promise<never>((_resolve, reject) => {
		end = reject;
	});
	const endAs = (code: string, message: string) =>
		end(Object.assign(new Error(message), { code }));
	connection.on("error", end);
	// Later than the step that was busy, which knows the reason.
	connection.on("end", () =>
		setImmediate(endAs, "ECONNECTION", "Connection closed"),
	);

	let deadline = performance.now();
	let timer: NodeJS.Timeout | undefined;
	const allow = (ms: number) => {
		deadline += ms;
		clearTimeout(timer);
		timer = setTimeout(() => {
			endAs("ETIMEDOUT", "The server took too long");
			connection.close();
		}, deadline - performance.now());
	};
	allow(LOGIN_TIMEOUT_MS);

	const run = async (): Promise<T> => {
		await step(connection, (done) => connection.connect(done));
		if (connection.allowsAuth) {
			await step(connection, (done) =>
				connection.login(loginOf(config, connection), done),
			);
		}
		return work(connection, allow);
	};
	return Promise.race([run(), ended]).finally(() => {
		clearTimeout(timer);
		connection.close();
	});
};

/**
 * nodemailer asks for a required STARTTLS also when the server doesn't offer it.
 * A server that doesn't know EHLO can't offer it.
 */
const isStartTlsMissing = ({
	command,
	responseCode = 0,
}: SmtpFailure): boolean =>
	command === "STARTTLS"
		? responseCode >= 500
		: command === "EHLO" && (responseCode === 500 || responseCode === 502);

const classifySmtpError = (
	{ startTls }: SmtpConfig,
	error: SmtpFailure,
	afterData = false,
): SmtpConnectionError | null => {
	const smtpCode = error.responseCode;

	if (startTls && isStartTlsMissing(error)) {
		return new StartTlsMissingError(error);
	}

	if (startTls && error.command === "STARTTLS" && smtpCode !== undefined) {
		return new SmtpConnectionError(
			"network",
			`The outgoing mail server can't switch to encryption right now: ${error.response?.trim()}`,
			error,
		);
	}

	// 4xx is "try again later" (RFC 4954), whatever the credentials are.
	if (
		error.code === "EAUTH" &&
		smtpCode !== undefined &&
		smtpCode >= 400 &&
		smtpCode < 500
	) {
		return new SmtpConnectionError(
			"network",
			`The outgoing server takes no login right now: ${error.response?.trim()}`,
			error,
			afterData,
		);
	}

	if (
		error.code === "EAUTH" ||
		(smtpCode !== undefined && smtpCode >= 500 && error.command === "AUTH")
	) {
		// The server's own words, when it gave any: a 535 reading
		// "SmtpClientAuthentication is disabled for the Tenant" is not a
		// failure signing in again clears, and the message can only say so
		// if the text survives the classification.
		return new SmtpConnectionError(
			"auth",
			error.response
				? `SMTP authentication failed: ${error.response.trim()}`
				: "SMTP authentication failed",
			error,
		);
	}

	if (error.code !== undefined && NETWORK_ERROR_CODES.has(error.code)) {
		return new SmtpConnectionError(
			"network",
			`SMTP connection failed: ${error.originalCode ?? error.code}`,
			error,
			afterData,
		);
	}

	return null;
};

/** The server's own 4xx or 5xx on the message, the one proof it kept no copy. */
const isRefusedMessage = ({ code, responseCode = 0 }: SmtpFailure): boolean =>
	code === "EMESSAGE" && responseCode >= 400 && responseCode < 600;

/** The message with the line ends it gets on its way to the server. */
const withWireLineEnds = async function* (
	content: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
	let held = "";
	for await (const piece of content) {
		const text = held + piece.toString("latin1");
		// Its line feed can be in the next piece.
		held = text.endsWith("\r") ? "\r" : "";
		const whole = text.slice(0, text.length - held.length);
		yield Buffer.from(whole.replace(/\r\n|\r|\n/g, "\r\n"), "latin1");
	}
};

/** Asks the envelope too, which takes no address whose domain can't be written. */
const isReadable = (value: string): boolean =>
	addressparser(value, { flatten: true }).every(
		(entry) =>
			entry.address &&
			new MimeNode("text/plain").setEnvelope({ to: [entry] }).getEnvelope().to
				.length > 0,
	);

/**
 * nodemailer leaves out a recipient that it reads no address in, and sends the
 * message to the others. It refuses such a sender, in words for developers.
 */
const unreadableAddress = ({
	from,
	to,
	cc = [],
	bcc = [],
}: MailMessage): SentToNobodyError | undefined => {
	if (!isReadable(from)) {
		return new SentToNobodyError(
			`Remit can't read the address of this account, "${from}", so this message was not sent to anybody. Add an account with its full address, such as ann@example.com, and send from that one.`,
		);
	}
	const recipient = [...to, ...cc, ...bcc].find((value) => !isReadable(value));
	return recipient === undefined
		? undefined
		: new SentToNobodyError(
				`Remit can't read the address in "${recipient}", so this message was not sent to anybody. Correct that recipient, then send this message again.`,
			);
};

type RefusedRecipient = SmtpFailure & { recipient: string };

/** nodemailer keeps the refusals on the envelope it sends, and goes on with the other recipients. */
const refusedRecipients = (
	envelope: MimeNodeEnvelope | undefined,
): RefusedRecipient[] =>
	(envelope?.rejectedErrors as RefusedRecipient[] | undefined) ?? [];

const refusedResult = (refused: RefusedRecipient[]): SendResult => {
	const permanent = refused.find(({ responseCode = 0 }) => responseCode >= 500);
	const { response, responseCode } = permanent ?? refused[0];
	const who = refused
		.map((one) => `${one.recipient} (${one.response?.trim()})`)
		.join(", ");
	return {
		success: false,
		response: response?.trim(),
		error: new SentToNobodyError(
			permanent
				? `The mail server refused ${who}, so this message was not sent to anybody. Correct or remove who was refused, then send this message again.`
				: `The mail server can't take mail for ${who} right now, so this message was not sent to anybody. Send it again later.`,
		),
		smtpCode: responseCode,
		isTransient: !permanent,
	};
};

/**
 * Send email via SMTP using Nodemailer. `onContent` gets the message piece by
 * piece, as the server gets it. Right before the end of the message goes out it
 * waits for `beforeEnd`. When that rejects, the message can't arrive, and this
 * rejects with the same error.
 *
 * Once this settles without `afterData`, the message can no longer arrive:
 * nodemailer takes the message off the socket before it reports a failure, and
 * no server accepts a message without its end.
 */
export const sendMail = async (
	config: SmtpConfig,
	message: MailMessage,
	onContent: (piece: Buffer) => void = () => {},
	beforeEnd: () => Promise<void> = async () => {},
): Promise<SendResult> => {
	const unreadable = unreadableAddress(message);
	if (unreadable) {
		return { success: false, error: unreadable, isTransient: false };
	}

	// Set before the end of the message goes out: from here the server may hold a copy.
	let afterData = false;
	let stopped: { error: unknown } | undefined;
	let envelope: MimeNodeEnvelope | undefined;
	const markEnd = async function* (
		content: AsyncIterable<Buffer>,
		allow: (ms: number) => void,
	) {
		// nodemailer reads this once every recipient has its answer.
		if (refusedRecipients(envelope).length > 0) {
			throw new Error("The server refused a recipient");
		}
		for await (const piece of withWireLineEnds(content)) {
			// A second for each KB, however slow the server takes it.
			allow(piece.length);
			onContent(piece);
			yield piece;
		}
		await beforeEnd().catch((error: unknown) => {
			stopped = { error };
			throw error;
		});
		afterData = true;
	};
	const transporter = nodemailer.createTransport({
		name: "SMTP",
		version: "1",
		send: ({ message: content }, done) => {
			withLogin(config, ANSWER_TIMEOUT_MS, async (connection, allow) => {
				const sending = content.getEnvelope();
				envelope = sending;
				// To the sender, to each recipient, before the message and after it.
				allow(ANSWER_TIMEOUT_MS * (sending.to.length + 3));
				content.processFunc((input: Readable) =>
					Readable.from(markEnd(input, allow)),
				);
				const sent = await step<{ response: string }>(connection, (done) =>
					connection.send(sending, content.createReadStream(), done),
				);
				return { ...sent, envelope: sending, messageId: content.messageId() };
			}).then((info) => done(null, info), done);
		},
	});

	return transporter
		.sendMail(toNodemailerOptions(message))
		.then((info) => ({
			success: true,
			messageId: info.messageId,
			response: info.response,
			isTransient: false,
		}))
		.catch((error: SmtpFailure) => {
			if (stopped) throw stopped.error;
			const refused = refusedRecipients(envelope);
			// A refused sender makes the server refuse the recipients too, and 421 is
			// about the connection.
			if (
				refused.length > 0 &&
				error.command !== "MAIL FROM" &&
				error.responseCode !== 421
			) {
				return refusedResult(refused);
			}
			const classified = classifySmtpError(config, error, afterData);
			if (classified) {
				throw classified;
			}

			// The server took in the whole message and gave neither a yes nor a no.
			if (afterData && !isRefusedMessage(error)) {
				throw new SmtpConnectionError(
					"network",
					`The outgoing server gave no clear answer: ${error.message}`,
					error,
					true,
				);
			}

			// 4xx: the server refuses for now. 5xx: it refuses for good.
			const smtpCode = error.responseCode;
			const isTransient =
				smtpCode !== undefined && smtpCode >= 400 && smtpCode < 500;
			return {
				success: false,
				response: error.response?.trim(),
				error,
				smtpCode,
				isTransient,
			};
		});
};

export const verifySmtpConnection = async (
	config: SmtpConfig,
): Promise<TestResult> =>
	withLogin(
		{
			...config,
			connectionTimeout: config.connectionTimeout ?? VERIFY_TIMEOUT_MS,
		},
		VERIFY_TIMEOUT_MS,
		async () => {},
	).then(
		(): TestResult => ({ success: true }),
		(error: SmtpFailure): TestResult => ({
			success: false,
			error: (classifySmtpError(config, error) ?? error).message,
		}),
	);
