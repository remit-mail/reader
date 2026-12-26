import { Readable } from "node:stream";
import type { TestResult } from "@remit/data-ports";
import nodemailer from "nodemailer";
import type { SMTPTransportGetSocket } from "nodemailer/lib/smtp-transport";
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
}

export type SmtpGetSocket = SMTPTransportGetSocket;

export interface SmtpServerConfig {
	host: string;
	port: number;
	secure: boolean; // true for TLS (465), false for STARTTLS (587)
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
 * Build nodemailer auth from SmtpCredentials.
 * IMPORTANT: never include accessToken values in error messages.
 */
const buildSmtpAuth = (
	user: string,
	credentials: SmtpCredentials,
):
	| { user: string; pass: string }
	| { type: "OAuth2"; user: string; accessToken: string } => {
	if (credentials.kind === "password") {
		return { user, pass: credentials.password };
	}
	if (credentials.kind === "accessToken") {
		return {
			type: "OAuth2" as const,
			user,
			accessToken: credentials.accessToken,
		};
	}
	// Exhaustiveness check — fails to compile if a new credential kind is added
	// without handling it here.
	const _exhaustive: never = credentials;
	throw new Error(`Unknown credential kind: ${JSON.stringify(_exhaustive)}`);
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

const transporterFor = (config: SmtpConfig, socketTimeout: number) => {
	const timeout = config.connectionTimeout ?? 30_000;
	return nodemailer.createTransport({
		host: config.host,
		port: config.port,
		secure: config.secure,
		auth: buildSmtpAuth(config.user, config.credentials),
		tls: config.tls,
		connectionTimeout: timeout,
		greetingTimeout: timeout,
		socketTimeout,
		getSocket: config.getSocket,
	});
};

const classifySmtpError = (
	error: SmtpFailure,
	afterData = false,
): SmtpConnectionError | null => {
	const smtpCode = error.responseCode;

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
		// failure signing in again clears, and the account card can only
		// say so if the text survives the classification.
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
	const transporter = transporterFor(config, 300_000);
	// Set before the end of the message goes out: from here the server may hold a copy.
	let afterData = false;
	let stopped: { error: unknown } | undefined;
	const markEnd = async function* (content: AsyncIterable<Buffer>) {
		for await (const piece of withWireLineEnds(content)) {
			onContent(piece);
			yield piece;
		}
		await beforeEnd().catch((error: unknown) => {
			stopped = { error };
			throw error;
		});
		afterData = true;
	};
	transporter.use("stream", (mail, done) => {
		mail.message.processFunc((content: Readable) =>
			Readable.from(markEnd(content)),
		);
		done();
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
			const classified = classifySmtpError(error, afterData);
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

			// 4xx = transient (retry), 5xx = permanent (no retry)
			const smtpCode = error.responseCode;
			const isTransient =
				smtpCode !== undefined && smtpCode >= 400 && smtpCode < 500;
			return {
				success: false,
				error,
				smtpCode,
				isTransient,
			};
		})
		.finally(() => transporter.close());
};

export const verifySmtpConnection = async (
	config: SmtpConfig,
): Promise<TestResult> => {
	const transporter = transporterFor(
		{
			...config,
			connectionTimeout: config.connectionTimeout ?? VERIFY_TIMEOUT_MS,
		},
		VERIFY_TIMEOUT_MS,
	);

	return transporter
		.verify()
		.then((): TestResult => ({ success: true }))
		.catch(
			(error: SmtpFailure): TestResult => ({
				success: false,
				error: (classifySmtpError(error) ?? error).message,
			}),
		)
		.finally(() => transporter.close());
};
