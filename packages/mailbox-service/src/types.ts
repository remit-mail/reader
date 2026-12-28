/**
 * Types for the remit-mailbox-service
 */

import type { Readable } from "node:stream";
import type { ImapTransport } from "imapflow";

export type { ImapTransport };

/**
 * Discriminated union of mail authentication credentials.
 *
 * Exactly one credential kind can be present at a time — the union makes
 * "both password and accessToken simultaneously" unrepresentable.
 */
export type MailCredentials =
	| { kind: "password"; password: string }
	| { kind: "accessToken"; accessToken: string };

/**
 * Classification of mail connection errors.
 */
export type MailConnectionErrorKind = "auth" | "network";

/**
 * Typed error for IMAP/SMTP connection failures.
 *
 * `kind: "auth"` — authentication rejected (bad credentials / token expired).
 * `kind: "network"` — transport-level failure (ECONNREFUSED, ETIMEDOUT, etc.),
 * or a server that takes no login right now.
 *
 * IMPORTANT: access tokens must NEVER appear in error messages or causes.
 */
export class MailConnectionError extends Error {
	readonly kind: MailConnectionErrorKind;

	constructor(kind: MailConnectionErrorKind, message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "MailConnectionError";
		this.kind = kind;
	}
}

/**
 * The mail server takes nothing more from this account for now, because it used too
 * much. That says nothing about the credentials, so the account stays signed in.
 *
 * The app reads its message as a wrong password when "login" or "auth" is in it, and
 * the server's own words can have both. They are in `cause`, for the log.
 */
export class RefusedForNowError extends MailConnectionError {
	constructor(serverWords: string) {
		super(
			"network",
			"The mail server takes nothing more from this account for now.",
			serverWords,
		);
		this.name = "RefusedForNowError";
	}
}

/**
 * A move that is a copy and then an erase stopped halfway. Running it again can
 * copy a mail twice, so only the person decides about that.
 */
export class MoveBrokenOffError extends Error {
	constructor(source: string, destination: string, cause?: unknown) {
		super(
			`The move of the mail in “${source}” to “${destination}” stopped halfway, so some of it can be in both folders. Deleting the folder again copies that mail once more`,
			{ cause },
		);
		this.name = "MoveBrokenOffError";
	}
}

/** How much of a mail is fetched at once. A larger mail is stored as its pieces come. */
export const FETCHED_PIECE_BYTES = 2 * 1024 * 1024;

/** The rest of a mail that is read in pieces did not come: it, or its folder, is not what it was. */
export class MailCutOffError extends Error {
	constructor(uid: number) {
		super(`Message UID ${uid} changed on the server while it was fetched`);
		this.name = "MailCutOffError";
	}
}

/** UIDs and ranges of them, so that a command stays short however much mail it is about. */
export type UidSet = readonly (number | `${number}:${number}`)[];

/** The mail server would not erase mail it still holds. */
export class ExpungeRefusedError extends Error {
	constructor(mailboxPath: string) {
		super(`The mail server would not erase the mail in “${mailboxPath}”`);
		this.name = "ExpungeRefusedError";
	}
}

/**
 * The server can only erase everything marked \Deleted in the folder at once, and
 * other mail is marked there. Nothing was erased.
 */
export class OtherMailMarkedError extends ExpungeRefusedError {
	constructor(mailboxPath: string) {
		super(mailboxPath);
		this.message = `Other mail is marked as deleted in ${mailboxPath}, and an erase would take it along`;
		this.name = "OtherMailMarkedError";
	}
}

/** The server answered, and the message still has the read or star state from before. */
export class FlagRefusedError extends Error {
	constructor(mailboxPath: string, uid: number, flagName: string) {
		super(`IMAP STORE of ${flagName} on UID ${uid} refused in ${mailboxPath}`);
		this.name = "FlagRefusedError";
	}
}

/** The server answered, and the folder no longer has the message. Another folder can have it. */
export class MailLeftFolderError extends Error {
	constructor(mailboxPath: string, uid: number) {
		super(`Message UID ${uid} is no longer in ${mailboxPath}`);
		this.name = "MailLeftFolderError";
	}
}

/**
 * IMAP connection configuration
 */
export interface ImapConnectionConfig {
	host: string;
	port: number;
	user: string;
	credentials: MailCredentials;
	tls: boolean;
	/** Without `tls`: never sign in before STARTTLS has encrypted the connection. */
	startTls: boolean;
	transport: ImapTransport;
	tlsOptions?: {
		rejectUnauthorized?: boolean;
		servername?: string;
	};
	/** Connection and greeting timeout in milliseconds */
	connTimeout?: number;
}

/**
 * IMAP connection state
 */
export type ImapConnectionState =
	| "disconnected"
	| "connecting"
	| "connected"
	| "authenticated"
	| "error";

/**
 * Namespace structure from IMAP NAMESPACE command
 */
export interface ImapNamespace {
	prefix: string;
	delimiter: string | false;
	extensions?: Array<{
		name: string;
		params: string[] | null;
	}>;
}

/**
 * IMAP namespaces grouped by type
 */
export interface ImapNamespaces {
	personal: ImapNamespace[];
	other: ImapNamespace[];
	shared: ImapNamespace[];
}

/**
 * IMAP mailbox status after opening
 */
export interface ImapBoxStatus {
	name: string;
	readOnly: boolean;
	uidvalidity: number;
	uidnext: number;
	flags: string[];
	permFlags: string[];
	persistentUIDs: boolean;
	messages: {
		total: number;
		new: number;
	};
	newKeywords: boolean;
}

/**
 * IMAP mailbox status from STATUS command
 */
export interface ImapMailboxStatus {
	messages: number;
	recent: number;
	unseen: number;
	uidNext: number;
	uidValidity: number;
	/** Highest modification sequence (CONDSTORE) as decimal digits of an unsigned 64-bit value. "0" if the server does not support CONDSTORE. */
	highestModseq: string;
	/** Count of messages flagged \Deleted but not yet expunged. */
	deletedCount: number;
}

/** What one STATUS reply answers. Counting marked mail takes the folder open. */
export type ImapStatusReply = Omit<ImapMailboxStatus, "deletedCount">;

/**
 * What a STATUS read came back with. `Refused` is a server NO on a connection
 * that is still usable; a lost connection throws instead.
 */
export type MailboxStatusRead =
	| { outcome: "Read"; status: ImapStatusReply }
	| { outcome: "Refused" };

/**
 * Which folder a path names and how much mail it holds, both from one STATUS
 * reply. `Refused` is a server NO. `Incomplete` is a reply that leaves either
 * value out: the folder is there, but nothing says which one it is.
 */
export type FolderIdentityRead =
	| { outcome: "Read"; uidValidity: number; messages: number }
	| { outcome: "Incomplete" }
	| { outcome: "Refused" };

/**
 * Flattened mailbox info for processing
 */
export interface FlatMailboxInfo {
	fullPath: string;
	name: string;
	delimiter: string;
	attributes: string[];
	parentPath: string | null;
}

export interface ImapAddress {
	name?: string;
	mailbox: string;
	host: string;
}

export interface ImapEnvelope {
	date: string;
	subject: string;
	from: ImapAddress[];
	sender: ImapAddress[];
	replyTo: ImapAddress[];
	to: ImapAddress[];
	cc: ImapAddress[];
	bcc: ImapAddress[];
	inReplyTo: string;
	messageId: string;
}

/**
 * Subset of imapflow's `MessageStructureObject` we depend on. Restated
 * here so non-imapflow code (and tests) can build fixtures without pulling
 * the imapflow types in.
 */
export interface ImapBodyStructure {
	/** Dot-numbered MIME path; absent on the root node. */
	part?: string;
	/** Full Content-Type, e.g. "text/plain" or "multipart/mixed". */
	type: string;
	parameters?: Record<string, string>;
	id?: string;
	description?: string;
	encoding?: string;
	size?: number;
	lineCount?: number;
	md5?: string;
	disposition?: string;
	dispositionParameters?: Record<string, string>;
	language?: string[];
	location?: string;
	childNodes?: ImapBodyStructure[];
}

/**
 * One server message from the cheap envelope-only FETCH the UIDVALIDITY
 * cursor rebuild uses (#1272): UID, ENVELOPE, size and INTERNALDATE, nothing
 * else — no flags, no BODYSTRUCTURE, no body fetch.
 */
export type ImapEnvelopeSnapshot = Pick<
	ImapMessage,
	"uid" | "envelope" | "internalDate" | "size"
>;

export interface ImapMessage {
	uid: number;
	seq: number;
	flags: string[];
	internalDate: Date;
	size: number;
	envelope?: ImapEnvelope;
	/** The message has more addresses than are read, so `envelope` holds the first. */
	areAddressesCut?: boolean;
	/**
	 * References header from RFC 2822.
	 * Contains Message-IDs of ancestor messages, with the first being the thread root.
	 */
	references?: string[];
	/** Its mailing list, as `extractListId` gives it. */
	listId?: string;
	/** Parsed BODYSTRUCTURE tree (RFC 9051 Section 7.5.2). */
	bodyStructure?: ImapBodyStructure;
	/**
	 * Per-message MODSEQ (RFC 7162) as decimal digits of an unsigned 64-bit
	 * value. Absent when the session has no CONDSTORE.
	 */
	modseq?: string;
}

/**
 * Result of a mailbox sync operation
 */
export interface MailboxSyncResult {
	created: number;
	updated: number;
	deleted: number;
	/** Folders holding something message sync has not applied yet. */
	unsyncedMailboxIds: string[];
	/** The server lists a folder that got no row, for example because it refused its STATUS. */
	isNewFolderUnread: boolean;
}

/** A message that changed, and the mod-sequence of that change. */
export type ImapChange = Pick<ImapMessage, "uid" | "modseq">;

/** What CHANGEDSINCE returned. */
export interface ImapChanges {
	changes: ImapChange[];
	/** False when a row came back unusable, so a change exists that `changes` does not hold. */
	complete: boolean;
}

/** The UIDs that an erase took out of a mailbox. */
export interface ErasedMail {
	erased: number[];
	/**
	 * The erased ones that nobody had marked `\Deleted` before. A client that
	 * moves by COPY plus `\Deleted` leaves a marked original behind, so a marked
	 * mail can be in another folder.
	 */
	unmarked: number[];
}

/**
 * Common interface for IMAP connections
 */
export interface IImapConnection {
	/** The server this connection was opened to, as its account names it. */
	readonly host: string;
	readonly state: ImapConnectionState;
	readonly isConnected: boolean;
	connect(): Promise<void>;
	disconnect(): Promise<void>;
	getNamespaces(): Promise<ImapNamespaces>;
	listMailboxes(nsPrefix?: string): Promise<FlatMailboxInfo[]>;
	/**
	 * Select a mailbox. One that is open already is not selected again, unless
	 * `reselect` asks for what the server holds now.
	 */
	openBox(
		mailboxPath: string,
		readOnly?: boolean,
		reselect?: boolean,
	): Promise<ImapBoxStatus>;
	/** Close the open mailbox. Erases nothing. */
	closeBox(): Promise<void>;
	search(criteria: unknown[]): Promise<number[]>;
	fetchMessages(uids: number[]): Promise<ImapMessage[]>;
	/**
	 * True when the session negotiated CONDSTORE (RFC 7162) AND the currently
	 * open mailbox keeps persistent mod-sequences. A mailbox that answered
	 * NOMODSEQ on SELECT reports false, as does any server that never
	 * advertised the extension. Requires a mailbox to be open.
	 */
	supportsCondstore(): boolean;
	/**
	 * The UID and MODSEQ of every message in the open mailbox whose MODSEQ is
	 * strictly greater than `sinceModseq` (RFC 7162 CHANGEDSINCE) — both messages
	 * that arrived and messages whose metadata changed. Requires a mailbox to be
	 * open.
	 *
	 * Throws when CONDSTORE is unavailable: the underlying client drops the
	 * modifier in that case, which would silently turn the call into a fetch of
	 * the entire mailbox.
	 */
	fetchChangedSince(sinceModseq: bigint): Promise<ImapChanges>;
	/** Only the flags of these messages. Requires a mailbox to be open. */
	fetchFlags(uids: number[]): Promise<Pick<ImapMessage, "uid" | "flags">[]>;
	/**
	 * Cheap envelope-only pass for the UIDVALIDITY cursor rebuild (#1272): UID
	 * + ENVELOPE + size + INTERNALDATE for every UID, no BODYSTRUCTURE, no flags,
	 * no body. Requires a mailbox to be open.
	 */
	fetchEnvelopeSnapshots(uids: number[]): Promise<ImapEnvelopeSnapshot[]>;
	fetchMessageBody(uid: number): Promise<Buffer | null>;
	/**
	 * `fetchMessageBody`, one piece of {@link FETCHED_PIECE_BYTES} at a time. The
	 * stream fails with a {@link MailCutOffError} unless all of it is the one mail.
	 * The connection fetches nothing else until the stream ends or is destroyed.
	 */
	openMessageBody(uid: number): Promise<Readable | null>;
	/**
	 * Fetch full message bodies for many UIDs in ONE pipelined ranged UID FETCH.
	 * Yields `{ uid, source }` per message. Requires a mailbox to be open (one
	 * SELECT for the whole batch).
	 */
	fetchMessageBodies(
		uids: number[],
	): AsyncGenerator<{ uid: number; source: Buffer }>;
	/**
	 * Add or remove one flag of one message. Requires the mailbox to be open for
	 * writing. Throws {@link FlagRefusedError} when the server still shows the
	 * read or star state from before, and {@link MailLeftFolderError} when a read
	 * or star change finds no message.
	 */
	changeFlag(
		uid: number,
		flagName: string,
		operation: "add" | "remove",
	): Promise<void>;
	/**
	 * Create a new mailbox.
	 */
	createMailbox(path: string): Promise<{ path: string; created: boolean }>;
	/**
	 * Delete a mailbox.
	 */
	deleteMailbox(path: string): Promise<{ path: string }>;
	/**
	 * Rename a mailbox.
	 */
	renameMailbox(
		oldPath: string,
		newPath: string,
	): Promise<{ path: string; newPath: string }>;
	/**
	 * Subscribe to a mailbox.
	 */
	subscribeMailbox(path: string): Promise<void>;
	/**
	 * Unsubscribe from a mailbox.
	 */
	unsubscribeMailbox(path: string): Promise<void>;
	/**
	 * Move messages to another mailbox.
	 * Returns mapping of source UIDs to destination UIDs. An empty one says that
	 * the move is not confirmed: the server doesn't tell, or nothing moved.
	 * Requires mailbox to be open.
	 *
	 * @param uids - Array of message UIDs to move
	 * @param destination - Destination mailbox path
	 * @returns Object with destination path, uidValidity, and uidMap
	 */
	moveMessages(
		uids: number[],
		destination: string,
	): Promise<{
		destination: string;
		uidValidity: number;
		uidMap: Map<number, number>;
	}>;
	/**
	 * Move this mail out of the open mailbox with one command. UIDs that the
	 * mailbox doesn't have are left out.
	 * Requires mailbox to be open.
	 * Answers false when the server refused, and throws when the connection is lost.
	 * On a server without MOVE that is a `MoveBrokenOffError`, and so is an erase
	 * that the server refused after the copy. Without UIDPLUS too, it throws
	 * {@link OtherMailMarkedError}, and changes nothing, when the server would
	 * erase other mail along with it.
	 */
	moveOut(uids: UidSet, destination: string): Promise<boolean>;
	/**
	 * Permanently delete messages (mark \Deleted + expunge).
	 * Requires mailbox to be open.
	 *
	 * @param uids - UIDs of the messages to delete
	 * @returns The ones the mailbox still held. Throws
	 *   {@link ExpungeRefusedError} when the server refuses, so none only ever
	 *   means there was nothing left to delete. Throws
	 *   {@link OtherMailMarkedError}, and changes nothing, when the server would
	 *   erase other mail along with them.
	 */
	deleteMessages(uids: UidSet): Promise<ErasedMail>;
	/**
	 * Get mailbox status without opening it.
	 * Uses IMAP STATUS command to get message counts.
	 *
	 * @param mailboxPath - Full path to the mailbox
	 * @returns Mailbox status including unseen count
	 */
	getMailboxStatus(mailboxPath: string): Promise<ImapMailboxStatus>;
	/**
	 * Read mailbox status, reporting a refused STATUS as an outcome rather
	 * than an error, for the mailbox sync that skips such a folder. It asks for
	 * several folders at once, so this opens none and leaves `deletedCount` out.
	 */
	readMailboxStatus(mailboxPath: string): Promise<MailboxStatusRead>;
	/**
	 * The status of the folders, by path, all from one command (LIST-STATUS, RFC
	 * 5819). Empty on a server without it. A folder that is missing here can be
	 * there all the same: only `readMailboxStatus` tells whether it was refused or
	 * is gone.
	 */
	readListedStatuses(): Promise<Map<string, ImapStatusReply>>;
	/** Read which folder the path names, for a caller about to delete it. */
	readFolderIdentity(mailboxPath: string): Promise<FolderIdentityRead>;
	/**
	 * Append a message to a mailbox via IMAP APPEND command.
	 *
	 * @param mailbox - Full path of the target mailbox
	 * @param message - RFC 822 message content
	 * @param flags - Optional flags to set on the message
	 * @returns Object with destination path, uidValidity, and uid of the appended message
	 */
	append(
		mailbox: string,
		message: string | Buffer,
		flags?: string[],
	): Promise<{
		destination: string;
		uidValidity: number;
		uid: number;
	}>;
}
