/** What the person does on the provider's consent page. */
export interface SignInAnswer {
	/** Who signs in. Otherwise `login_hint` decides, or the only account there is. */
	account?: string;
	/** The person presses "Cancel". */
	refuse?: boolean;
}

export interface Failure {
	method?: string;
	/** A part of the path, for example `/token` or an event's id. */
	path?: string;
	times?: number;
	/**
	 * `LoseAnswer` does the work and then cuts the line. `LoseRequest` cuts it
	 * before anything happens. Anything else is an answer that does no work.
	 */
	with: "LoseAnswer" | "LoseRequest" | { status: number; reason: string };
}

export interface SeenRequest {
	method: string;
	/** With its query. */
	path: string;
	status: number | "LoseAnswer" | "LoseRequest";
}

/** A mail that went out over SMTP, as the provider files its copy in Sent. */
export interface SentMail {
	account: string;
	to: string[];
	/** One character per byte. */
	content: string;
}

export interface MailServers {
	imap: MailServerAddress;
	smtp: MailServerAddress;
}

export interface MailServerAddress {
	host: string;
	port: number;
	tls: boolean;
	startTls: boolean;
}

/**
 * An IMAP server that holds the mailboxes, one per address and all with this
 * password. The stand-in checks the sign-in, and the store does the rest.
 */
export interface MailStore {
	host: string;
	port?: number;
	password: string;
}

/** What a test can ask of every stand-in. */
export interface SharedControls<Answer extends SignInAnswer = SignInAnswer> {
	/** Answers the next consent page. Without one the person agrees to everything. */
	nextSignIn(answer: Answer): void;
	/** The provider ends every sign-in of this person. */
	endSignIn(account: string): void;

	/** Where its IMAP and SMTP server listen. */
	mailServers(): MailServers;
	/** The next connection to this server lets nobody in, whatever the token. */
	refuseNextLogin(server: keyof MailServers): void;
	sentMails(): SentMail[];

	failNext(failure: Failure): void;
	/**
	 * How long the provider waits before it looks at a request, from now on. What
	 * waits already goes on at once. So a test can hold it still with a long time,
	 * and let it go with 0.
	 */
	slowDown(milliseconds: number): void;
	/** Moves the provider's clock, so tokens and reports run out. */
	passTime(seconds: number): void;

	requests(): SeenRequest[];
}

/** What came of a call. The status that the address answered, once it did. */
export type CallOutcome =
	| number
	| "Sending"
	| "Lost"
	| "Unreachable"
	| "NoRoute";
