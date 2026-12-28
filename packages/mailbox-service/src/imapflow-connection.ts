/**
 * ImapFlow-based IMAP connection
 *
 * Modern async/await replacement for the node-imap based ImapConnection.
 * Provides the same interface but uses ImapFlow under the hood.
 */

import { Readable, type Transform } from "node:stream";
import { MessageSystemFlag } from "@remit/domain-enums";
import type { ImapFlow, StatusObject, StatusQuery } from "imapflow";
import { AddressListBound } from "./address-list-bound.js";
import { extractListId } from "./filters/list-id.js";
import { statusOrThrow } from "./mailbox-status.js";
import type {
	ErasedMail,
	FlatMailboxInfo,
	FolderIdentityRead,
	ImapAddress,
	ImapBoxStatus,
	ImapChange,
	ImapChanges,
	ImapConnectionConfig,
	ImapConnectionState,
	ImapEnvelopeSnapshot,
	ImapMailboxStatus,
	ImapMessage,
	ImapNamespaces,
	ImapStatusReply,
	MailboxStatusRead,
	MailCredentials,
	UidSet,
} from "./types.js";
import {
	ExpungeRefusedError,
	FETCHED_PIECE_BYTES,
	FlagRefusedError,
	MailConnectionError,
	MailCutOffError,
	MailLeftFolderError,
	MoveBrokenOffError,
	OtherMailMarkedError,
	RefusedForNowError,
} from "./types.js";

/**
 * Convert an envelope date into an ISO string, tolerating non-Date values.
 *
 * imapflow types `envelope.date` as a Date, but a malformed `Date:` header can
 * leave it as a string or other value at runtime. Returns "" for absent or
 * invalid dates so one bad header never poisons the whole fetch batch.
 */
export const toIsoDateString = (value: unknown): string => {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? "" : value.toISOString();
	}
	if (typeof value === "string" || typeof value === "number") {
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? "" : date.toISOString();
	}
	return "";
};

/**
 * Coerce an IMAP INTERNALDATE into a valid `Date`, tolerating malformed input.
 *
 * INTERNALDATE is the server's receive time and is almost always a clean Date.
 * But a broken server (or an unexpected imapflow runtime value) can yield a
 * string that `new Date` cannot parse, or a wholly unexpected type. Either way
 * `getTime()` would be `NaN`, which is the message's date-of-last-resort — it
 * is the fallback `parseHeaderDate` uses and is stored as the message's
 * `internalDate` — so a `NaN` here silently corrupts every downstream date and
 * gets rejected by ElectroDB, permanently failing the message.
 *
 * When the value cannot produce a valid Date we fall back to `now` so the
 * message still syncs with an approximate receive time rather than being
 * dropped. Returns `null` only for a genuinely absent value, which the caller
 * skips (a transient imapflow artifact, see #408 — not bad data).
 */
export const toInternalDate = (value: unknown): Date | null => {
	if (value == null) return null;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? new Date() : value;
	}
	if (typeof value === "string" || typeof value === "number") {
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? new Date() : date;
	}
	return new Date();
};

const FLAG_CRITERIA: Record<string, Record<string, boolean>> = {
	ALL: {},
	SEEN: { seen: true },
	UNSEEN: { seen: false },
	FLAGGED: { flagged: true },
	UNFLAGGED: { flagged: false },
	DELETED: { deleted: true },
	UNDELETED: { deleted: false },
	ANSWERED: { answered: true },
	UNANSWERED: { answered: false },
	DRAFT: { draft: true },
	UNDRAFT: { draft: false },
};

const VALUE_CRITERIA: Record<string, string> = {
	UID: "uid",
	SEQ: "seq",
	FROM: "from",
	TO: "to",
	SUBJECT: "subject",
	SINCE: "since",
	BEFORE: "before",
};

const unsupported = (criterion: unknown): Error =>
	new Error(
		`Unsupported IMAP search criterion ${JSON.stringify(criterion)} — dropping it would widen the query to SEARCH ALL`,
	);

const applyValueCriterion = (
	result: Record<string, unknown>,
	header: Map<string, string>,
	criterion: unknown[],
): void => {
	const [key, ...values] = criterion;
	if (typeof key !== "string") throw unsupported(criterion);

	if (key.toUpperCase() === "HEADER") {
		const [name, value] = values;
		if (values.length !== 2 || typeof name !== "string") {
			throw unsupported(criterion);
		}
		if (typeof value !== "string" && value !== true) {
			throw unsupported(criterion);
		}
		header.set(name.toLowerCase(), value === true ? "" : value);
		return;
	}

	const field = VALUE_CRITERIA[key.toUpperCase()];
	if (field === undefined || values.length !== 1) throw unsupported(criterion);
	result[field] = values[0];
};

/**
 * Compile node-imap style search criteria into an ImapFlow search object.
 *
 * A criterion this does not understand throws, and so does an empty criteria
 * list. imapflow reads an empty object as `SEARCH ALL`
 * (`imapflow/lib/commands/search.js`), so quietly skipping one turns a narrow
 * probe into "every message in the mailbox" — the reconcile and move paths then
 * act on a stranger's UID (#912). Header names accumulate in a Map so that a
 * name like `__proto__` lands as a query term rather than hitting the
 * prototype setter and vanishing.
 *
 * Values travel as structured tokens, never interpolated into a criterion
 * string, so a quote or a CRLF in a header value cannot alter the query.
 */
export const convertSearchCriteria = (
	criteria: unknown[],
): Record<string, unknown> => {
	if (criteria.length === 0) {
		throw new Error(
			"Empty IMAP search criteria list — it would compile to SEARCH ALL",
		);
	}

	const result: Record<string, unknown> = {};
	const header = new Map<string, string>();

	for (const criterion of criteria) {
		if (typeof criterion === "string") {
			const flags = FLAG_CRITERIA[criterion.toUpperCase()];
			if (flags === undefined) throw unsupported(criterion);
			Object.assign(result, flags);
			continue;
		}
		if (Array.isArray(criterion)) {
			applyValueCriterion(result, header, criterion);
			continue;
		}
		throw unsupported(criterion);
	}

	if (header.size > 0) result.header = Object.fromEntries(header);
	return result;
};

/**
 * imapflow's own way to send a command, which has no type. It throws on NO and
 * BAD, except on a NO that says some messages no longer exist: it takes that for
 * a partial FETCH, whatever the command was, and resolves.
 */
interface ImapExec {
	exec(
		command: string,
		attributes: [],
		...options: unknown[]
	): Promise<{ response: { command: string }; next: () => void }>;
}

/**
 * imapflow's own reader of what the server sends, which has no type. Everything
 * passes it, after TLS and compression. It can change in any release, so
 * `package.json` pins the exact version.
 */
interface ImapReader {
	streamer: Transform;
}

const SYNC_STATUS = {
	messages: true,
	recent: true,
	unseen: true,
	uidNext: true,
	uidValidity: true,
	highestModseq: true,
} satisfies StatusQuery;

const toStatusReply = (status: StatusObject): ImapStatusReply => ({
	messages: status.messages ?? 0,
	recent: status.recent ?? 0,
	unseen: status.unseen ?? 0,
	uidNext: status.uidNext ?? 0,
	uidValidity: Number(status.uidValidity ?? 0),
	highestModseq: (status.highestModseq ?? 0n).toString(),
});

const boundAddressLists = (client: ImapFlow, bound: AddressListBound): void => {
	const { streamer } = client as unknown as ImapReader;
	const transform = streamer._transform.bind(streamer);
	streamer._transform = (chunk, encoding, next) =>
		transform(bound.read(chunk), encoding, next);
};

/**
 * ImapFlow-based IMAP connection
 *
 * Drop-in replacement for ImapConnection using the ImapFlow library.
 * Benefits:
 * - Native async/await API (no callback wrapping)
 * - Built-in envelope parsing that works with mokapi
 * - Proper IDLE support with events
 * - Built-in TypeScript types
 * - Active maintenance
 */
export class ImapFlowConnection {
	private client: ImapFlow | null = null;
	private _state: ImapConnectionState = "disconnected";
	private config: ImapConnectionConfig;
	private currentMailbox: string | null = null;
	private currentMailboxReadOnly = true;
	private addressListBound = new AddressListBound();
	/** Set once the server refuses this session for now. No command follows. */
	private refusal: RefusedForNowError | null = null;

	constructor(config: ImapConnectionConfig) {
		this.config = config;
	}

	get host(): string {
		return this.config.host;
	}

	/**
	 * Current connection state
	 */
	get state(): ImapConnectionState {
		return this._state;
	}

	/**
	 * Whether the connection is established and authenticated
	 */
	get isConnected(): boolean {
		return this._state === "authenticated" && !this.refusal;
	}

	/**
	 * Connects, and tries once more at once when there is no answer. A login that the
	 * server answered with a no is not tried again, and neither is a server without the
	 * STARTTLS that the account needs.
	 */
	connect = (): Promise<void> =>
		this.connectOnce().catch((error: unknown) => {
			const isAnswer =
				error instanceof LoginUnavailableError ||
				error instanceof RefusedForNowError ||
				error instanceof StartTlsMissingError ||
				(error instanceof MailConnectionError && error.kind === "auth");
			if (isAnswer) throw error;
			return this.connectOnce();
		});

	/**
	 * Connect once, without retrying. A failure is classified into a
	 * MailConnectionError where possible and leaves the connection closed.
	 */
	connectOnce = async (): Promise<void> => {
		if (this.client) {
			throw new Error("Already connected");
		}

		await this.attemptConnect().catch((error: unknown) => {
			this.cleanup();
			throw (
				classifyImapError(error, `${this.config.host}:${this.config.port}`) ??
				error
			);
		});
	};

	/**
	 * Single connection attempt
	 */
	private attemptConnect = async (): Promise<void> => {
		this._state = "connecting";
		this.refusal = null;

		// Determine TLS options
		// When secure is false, STARTTLS may still be used, so we need to handle self-signed certs
		const tlsOptions = this.config.tlsOptions
			? {
					rejectUnauthorized: this.config.tlsOptions.rejectUnauthorized ?? true,
				}
			: !this.config.tls
				? {
						// Allow self-signed certs when TLS is disabled (for STARTTLS)
						rejectUnauthorized: false,
					}
				: undefined;

		const auth = buildImapAuth(this.config.user, this.config.credentials);

		const { ImapFlow } = await import("imapflow");
		const client = new ImapFlow({
			host: this.config.host,
			port: this.config.port,
			secure: this.config.tls,
			// Left out, imapflow still switches to encryption when the server offers it.
			doSTARTTLS: (!this.config.tls && this.config.startTls) || undefined,
			transport: this.config.transport,
			connectionTimeout: this.config.connTimeout,
			greetingTimeout: this.config.connTimeout,
			servername: this.config.tlsOptions?.servername,
			auth,
			tls: tlsOptions,
			// Disable auto IDLE to work around servers that don't handle IDLE correctly
			// This is equivalent to node-imap's forceNoop: true
			disableAutoIdle: true,
			logger: false, // Disable verbose logging
		});
		this.client = client;
		this.addressListBound = new AddressListBound();
		boundAddressLists(client, this.addressListBound);

		client.on("close", () => {
			this.keepRefusal(byeOf(client));
			this._state = "disconnected";
			this.client = null;
			this.currentMailbox = null;
		});

		client.on("error", () => {
			this._state = "error";
		});

		await client.connect();
		this._state = "authenticated";
		this.watchRefusals(client);
	};

	/**
	 * Every command goes through imapflow's `exec`. Many of its commands answer a
	 * refusal with `false`, and then nobody can tell what the server said.
	 */
	private watchRefusals = (client: ImapFlow): void => {
		const commands = client as ImapFlow & ImapExec;
		const exec = commands.exec.bind(client);
		commands.exec = (command, ...rest) => {
			const answer = exec(command, ...rest).catch((error: unknown) => {
				// imapflow waits and sends a throttled FETCH again by itself.
				const isSentAgain =
					command.endsWith("FETCH") &&
					(error as { code?: string }).code === "ETHROTTLE";
				if (!isSentAgain) this.keepRefusal(error);
				this.checkRefusal();
				throw error;
			});
			// As in imapflow: it can fail before its command waits for it.
			answer.catch(() => {});
			return answer;
		};
	};

	private keepRefusal = (answer: unknown): void => {
		this.refusal ??= refusalForNow(answer);
	};

	/** Throws when the server refused this session for now. */
	private checkRefusal = (): void => {
		if (this.client) this.keepRefusal(byeOf(this.client));
		if (this.refusal) throw this.refusal;
	};

	/**
	 * Cleanup client state for retry
	 */
	private cleanup = (): void => {
		if (this.client) {
			this.client.close();
			this.client = null;
		}
		this._state = "disconnected";
		this.currentMailbox = null;
	};

	/**
	 * Disconnect from the IMAP server
	 */
	disconnect = async (): Promise<void> => {
		if (!this.client) {
			return;
		}

		const client = this.client;

		// Use a timeout to avoid hanging on logout
		const timeoutPromise = new Promise<void>((resolve) => {
			setTimeout(() => {
				// Force close if logout doesn't complete
				client.close();
				resolve();
			}, 5000);
		});

		try {
			await Promise.race([client.logout(), timeoutPromise]);
		} catch {
			// Ignore errors during disconnect, force close
			client.close();
		} finally {
			this._state = "disconnected";
			this.client = null;
			this.currentMailbox = null;
		}
	};

	/**
	 * Get IMAP namespaces
	 *
	 * Note: ImapFlow doesn't expose namespaces directly, so we return
	 * the default namespace. The mailbox listing works without explicit
	 * namespace handling in ImapFlow.
	 */
	getNamespaces = async (): Promise<ImapNamespaces> => {
		this.ensureConnected();

		// ImapFlow doesn't expose NAMESPACE info, return defaults
		// This is sufficient as ImapFlow handles namespaces internally
		return {
			personal: [{ prefix: "", delimiter: "/" }],
			other: [],
			shared: [],
		};
	};

	/**
	 * List all mailboxes as a flat list, preserving original paths from server.
	 * This avoids path corruption from split/join operations.
	 *
	 * @param nsPrefix - Optional namespace prefix to filter mailboxes
	 */
	listMailboxes = async (nsPrefix?: string): Promise<FlatMailboxInfo[]> => {
		this.ensureConnected();

		const mailboxes = await this.client?.list();
		if (!Array.isArray(mailboxes)) {
			throw new Error("IMAP LIST failed");
		}
		const result: FlatMailboxInfo[] = [];

		for (const mailbox of mailboxes) {
			// Filter by namespace prefix if provided
			if (nsPrefix !== undefined && !mailbox.path.startsWith(nsPrefix)) {
				continue;
			}

			// Extract name from path (last component)
			const pathParts = mailbox.path.split(mailbox.delimiter);
			const name = pathParts[pathParts.length - 1] || mailbox.path;
			const parentPath =
				pathParts.length > 1
					? pathParts.slice(0, -1).join(mailbox.delimiter)
					: null;

			result.push({
				fullPath: mailbox.path, // Use original path from server
				name,
				delimiter: mailbox.delimiter,
				attributes: this.convertFlags(mailbox.flags),
				parentPath,
			});
		}

		return result;
	};

	/**
	 * Convert ImapFlow flags Set to string array
	 */
	private convertFlags = (flags: Set<string> | undefined): string[] => {
		if (!flags) return [];
		return Array.from(flags);
	};

	/**
	 * Open a mailbox for reading
	 *
	 * @param mailboxPath - Full path to the mailbox (e.g., "INBOX", "[Gmail]/Sent")
	 * @param readOnly - Whether to open read-only (default: true)
	 */
	openBox = async (
		mailboxPath: string,
		readOnly = true,
		reselect = false,
	): Promise<ImapBoxStatus> => {
		this.ensureConnected();

		// Idempotency guard: re-selecting the currently-open mailbox is a no-op
		// SELECT on the wire. `mailbox` exposes the live, already-selected box, so
		// we can return its status without paying for another round-trip — this is
		// what lets a batch issue one SELECT and many fetches on the same box. A
		// read-only open does not cover a read-write request: a pooled connection
		// a sync left EXAMINEd must SELECT before a STORE, MOVE or EXPUNGE.
		//
		// A reselect asks anyway. A session that already had the folder open keeps
		// answering for mail another client has moved out since, and imapflow's
		// noop() drops its own failure where a SELECT throws.
		if (
			!reselect &&
			this.currentMailbox === mailboxPath &&
			this.client?.mailbox &&
			(readOnly || !this.currentMailboxReadOnly)
		) {
			return this.toBoxStatus(this.client.mailbox, readOnly);
		}

		const mailbox = await this.client?.mailboxOpen(mailboxPath, {
			readOnly,
		});

		if (!mailbox) {
			throw new Error(`Failed to open mailbox: ${mailboxPath}`);
		}

		this.currentMailbox = mailboxPath;
		this.currentMailboxReadOnly = readOnly;

		return this.toBoxStatus(mailbox, readOnly);
	};

	/**
	 * Build an ImapBoxStatus from an imapflow MailboxObject.
	 */
	private toBoxStatus = (
		mailbox: {
			path: string;
			delimiter: string;
			flags: Set<string>;
			permanentFlags?: Set<string>;
			uidValidity: bigint;
			uidNext: number;
			exists: number;
			readOnly?: boolean;
		},
		readOnly: boolean,
	): ImapBoxStatus => {
		const pathParts = mailbox.path.split(mailbox.delimiter);
		const name = pathParts[pathParts.length - 1] || mailbox.path;

		return {
			name,
			readOnly: mailbox.readOnly ?? readOnly,
			uidvalidity: Number(mailbox.uidValidity),
			uidnext: mailbox.uidNext,
			flags: Array.from(mailbox.flags || []),
			permFlags: Array.from(mailbox.permanentFlags || []),
			persistentUIDs: true, // ImapFlow assumes persistent UIDs
			messages: {
				total: mailbox.exists,
				new: 0, // ImapFlow doesn't provide unseen count on open
			},
			newKeywords: mailbox.permanentFlags?.has("\\*") ?? false,
		};
	};

	/**
	 * Close the open mailbox. CLOSE erases every mail marked \Deleted, except in
	 * a mailbox that is open read-only (RFC 3501 6.4.2).
	 */
	closeBox = async (): Promise<void> => {
		this.ensureConnected();

		if (this.currentMailbox) {
			await this.openBox(
				this.currentMailbox,
				true,
				!this.currentMailboxReadOnly,
			);
			await this.client?.mailboxClose();
			this.currentMailbox = null;
		}
	};

	/**
	 * Search for messages, answering UIDs.
	 *
	 * imapflow answers a successful SEARCH with an array — empty when the
	 * server matched nothing — and `false` when the command failed or no
	 * mailbox was selected. Collapsing the two into `[]` makes a failed SEARCH
	 * indistinguishable from an empty mailbox, and every caller here acts on
	 * emptiness by deleting something: the cursor rebuild reads it as "every
	 * local row is stale", and {@link isMessageGoneFromOpenMailbox} reads it as
	 * "this message is gone". A failure therefore throws.
	 */
	search = async (criteria: unknown[]): Promise<number[]> => {
		this.ensureConnected();

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		const searchQuery = convertSearchCriteria(criteria);

		const result = await this.client?.search(searchQuery, { uid: true });
		this.checkRefusal();
		if (!Array.isArray(result)) {
			throw new Error(`IMAP SEARCH failed in mailbox ${this.currentMailbox}`);
		}
		return result;
	};

	/**
	 * Fetch messages by UID
	 *
	 * Uses ImapFlow's native envelope parsing which works correctly
	 * with all IMAP servers including mokapi.
	 */
	fetchMessages = async (uids: number[]): Promise<ImapMessage[]> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) {
			return [];
		}

		const messages: ImapMessage[] = [];
		const range = uids.join(",");
		const { cutRows } = this.addressListBound;
		cutRows.clear();

		const fetchIterator = client.fetch(
			range,
			{
				uid: true,
				flags: true,
				envelope: true,
				bodyStructure: true,
				internalDate: true,
				size: true,
				headers: ["references", "list-id"],
			},
			{ uid: true },
		);

		// Connection may have been lost - fetch returns an async iterable
		if (!fetchIterator) {
			throw new Error(`IMAP connection lost while fetching messages: ${range}`);
		}

		for await (const msg of fetchIterator) {
			// imapflow occasionally yields a row with undefined uid or internalDate
			// on back-to-back FETCH calls (e.g. after a body-fetch on the same UID).
			// See #408 for the investigation. This is the client library glitching,
			// not the message being malformed, so the row is dropped rather than
			// quarantined — recording it as a defective message would advance a
			// cursor past mail that is fine (issue #72).
			//
			// Dropping it is only safe because the caller treats a requested UID
			// with no row as unconsumed and holds its watermark below it. It used
			// to advance regardless, which is how a transient client glitch turned
			// into a message never fetched again.
			if (msg.uid == null || msg.internalDate == null) {
				continue;
			}

			// Coerce INTERNALDATE without ever throwing: a malformed value must not
			// abort the whole fetch batch. A bad value falls back to now; an absent
			// one cannot reach here, having been dropped above.
			const internalDate = toInternalDate(msg.internalDate) ?? new Date();

			const { references, listId } = await this.parseHeaders(msg.headers);

			messages.push({
				uid: msg.uid,
				seq: msg.seq,
				flags: Array.from(msg.flags || []),
				internalDate,
				size: msg.size ?? 0,
				envelope: this.convertEnvelope(msg.envelope),
				references,
				listId,
				bodyStructure: msg.bodyStructure,
				...(cutRows.has(msg.seq) ? { areAddressesCut: true } : {}),
				...(msg.modseq != null ? { modseq: msg.modseq.toString() } : {}),
			});
		}

		return messages;
	};

	/**
	 * True when this session negotiated CONDSTORE (RFC 7162) and the open
	 * mailbox keeps persistent mod-sequences.
	 *
	 * Both halves matter. `enabled` reflects the ENABLE exchange, not merely
	 * the advertised capability, and a server may still answer NOMODSEQ for an
	 * individual mailbox — in which case RFC 7162 Section 3.1.2.2 requires it
	 * to reject CHANGEDSINCE with a BAD response.
	 */
	supportsCondstore = (): boolean => {
		const { client } = this;
		if (!client?.mailbox) return false;
		return client.enabled.has("CONDSTORE") && !client.mailbox.noModseq;
	};

	/**
	 * The UID and MODSEQ of everything in the open mailbox whose MODSEQ is
	 * strictly greater than `sinceModseq` — new arrivals and metadata changes to
	 * messages already synced, in one pass over the whole UID space. A round
	 * then fetches only the messages it applies.
	 *
	 * The CONDSTORE guard is load-bearing rather than defensive: imapflow drops
	 * the CHANGEDSINCE modifier when the extension is unavailable, so the same
	 * call would degrade into a fetch of every message in the mailbox.
	 */
	fetchChangedSince = async (sinceModseq: bigint): Promise<ImapChanges> => {
		this.ensureConnected();
		const { client } = this;

		if (!client || !this.supportsCondstore()) {
			throw new Error(
				"CHANGEDSINCE requires CONDSTORE on both the session and the open mailbox",
			);
		}

		const fetchIterator = client.fetch(
			"1:*",
			{ uid: true },
			{ uid: true, changedSince: sinceModseq },
		);

		if (!fetchIterator) {
			throw new Error("IMAP connection lost while fetching changes");
		}

		// A message that changes while the server answers comes back twice, the
		// second time with its new mod-sequence.
		const changes = new Map<number, ImapChange>();
		let complete = true;
		for await (const { uid, modseq } of fetchIterator) {
			if (uid == null) {
				complete = false;
				continue;
			}
			changes.set(uid, {
				uid,
				...(modseq != null ? { modseq: modseq.toString() } : {}),
			});
		}
		return { changes: [...changes.values()], complete };
	};

	fetchFlags = async (
		uids: number[],
	): Promise<Pick<ImapMessage, "uid" | "flags">[]> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) return [];

		const fetchIterator = client.fetch(
			uids.join(","),
			{ uid: true, flags: true },
			{ uid: true },
		);

		if (!fetchIterator) {
			throw new Error("IMAP connection lost while fetching flags");
		}

		const rows: Pick<ImapMessage, "uid" | "flags">[] = [];
		for await (const { uid, flags } of fetchIterator) {
			// A row without its flags is no mail without marks (#408).
			if (uid != null && flags) rows.push({ uid, flags: [...flags] });
		}
		return rows;
	};

	/**
	 * Cheap envelope-only FETCH for the UIDVALIDITY cursor rebuild (#1272):
	 * UID, ENVELOPE, size and INTERNALDATE only — no flags, no BODYSTRUCTURE, no
	 * References header, no body. Deliberately lighter than {@link
	 * fetchMessages} so a rebuild pass over a large mailbox stays cheap (epic
	 * #1281 invariant 6).
	 */
	fetchEnvelopeSnapshots = async (
		uids: number[],
	): Promise<ImapEnvelopeSnapshot[]> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) {
			return [];
		}

		const uidRange = uids.join(",");

		const fetchIterator = client.fetch(
			uidRange,
			{ uid: true, envelope: true, internalDate: true, size: true },
			{ uid: true },
		);

		if (!fetchIterator) {
			throw new Error(
				`IMAP connection lost while fetching envelope snapshots: ${uidRange}`,
			);
		}

		const snapshots: ImapEnvelopeSnapshot[] = [];

		for await (const msg of fetchIterator) {
			// Same defensive skip as fetchMessages (#408) — an occasional row
			// with no uid/internalDate must not abort the whole batch.
			if (msg.uid == null || msg.internalDate == null) {
				continue;
			}

			const internalDate = toInternalDate(msg.internalDate);
			if (internalDate === null) {
				continue;
			}

			// A rebuild asks for the whole folder and knows a mail by its sender,
			// so nobody else on it is kept.
			const { envelope } = msg;
			snapshots.push({
				uid: msg.uid,
				envelope: this.convertEnvelope(
					envelope && {
						date: envelope.date,
						subject: envelope.subject,
						messageId: envelope.messageId,
						from: envelope.from?.slice(0, 1),
					},
				),
				internalDate,
				size: msg.size ?? 0,
			});
		}

		return snapshots;
	};

	/**
	 * Fetch the full message body (RFC822 source) for a single message by UID.
	 *
	 * @param uid - The UID of the message to fetch
	 * @returns The raw message body, or null when the UID FETCH matched no message
	 */
	fetchMessageBody = async (uid: number): Promise<Buffer | null> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		const message = await client.fetchOne(
			String(uid),
			{ uid: true, source: true },
			{ uid: true },
		);
		if (message && message.source) return message.source;

		if (!client.usable || !client.mailbox) {
			this.checkRefusal();
			throw new MailConnectionError(
				"network",
				`IMAP connection lost while downloading message UID ${uid}`,
			);
		}

		return null;
	};

	openMessageBody = async (uid: number): Promise<Readable | null> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		const { mailbox } = client;
		const failureOf = (error: unknown): unknown =>
			this.refusal ??
			((error as { code?: string }).code === "DownloadIncomplete"
				? new MailCutOffError(uid)
				: (classifyImapError(
						error,
						`${this.config.host}:${this.config.port}`,
					) ?? error));
		const { content, meta } = await client
			.download(String(uid), undefined, {
				uid: true,
				chunkSize: FETCHED_PIECE_BYTES,
			})
			.catch((error: unknown) => {
				throw failureOf(error);
			});
		const checkConnection = (): void => {
			if (client.usable && client.mailbox) return;
			this.checkRefusal();
			throw new MailConnectionError(
				"network",
				`IMAP connection lost while downloading message UID ${uid}`,
			);
		};
		if (!content) {
			checkConnection();
			return null;
		}

		const pieces = async function* (): AsyncGenerator<Buffer> {
			let bytes = 0;
			try {
				for await (const piece of content) {
					checkConnection();
					// The number stands for another mail once the folder is opened again.
					if (client.mailbox !== mailbox) throw new MailCutOffError(uid);
					bytes += piece.length;
					yield piece;
				}
			} catch (error) {
				throw failureOf(error);
			}
			// Dovecot answers a mail expunged meanwhile with no data and no error, which
			// imapflow takes for its end.
			const mayBeCut = bytes % FETCHED_PIECE_BYTES === 0;
			if (mayBeCut && bytes < (meta.expectedSize ?? 0)) {
				throw new MailCutOffError(uid);
			}
		};
		const mail = Readable.from(pieces(), { objectMode: false });
		// A stream closed before it is read never starts the pieces.
		return mail.once("close", () => content.destroy());
	};

	async *fetchMessageBodies(
		uids: number[],
	): AsyncGenerator<{ uid: number; source: Buffer }> {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) {
			return;
		}

		const uidRange = uids.join(",");

		const fetchIterator = client.fetch(
			uidRange,
			{ uid: true, source: true },
			{ uid: true },
		);

		if (!fetchIterator) {
			this.checkRefusal();
			throw new MailConnectionError(
				"network",
				`IMAP connection lost while fetching message bodies: ${uidRange}`,
			);
		}

		try {
			for await (const msg of fetchIterator) {
				// imapflow can yield a row with an undefined uid or no source on
				// back-to-back FETCH calls, and Dovecot answers `source: false` for a
				// message another client expunged; skip it rather than crash the batch
				// — the caller treats any UID it never sees as failed and re-enqueues
				// it. See #408.
				if (msg.uid == null || !msg.source) {
					continue;
				}

				yield { uid: msg.uid, source: msg.source };
			}
		} catch (error) {
			// A mid-stream socket drop surfaces as imapflow's
			// `new Error("Connection closed")` with code `EConnectionClosed` — a
			// string the rest of the code never matches on. Re-throw it as the
			// typed MailConnectionError so the caller's fail-fast path triggers and
			// re-enqueues the not-yet-yielded UIDs instead of failing the record.
			throw (
				classifyImapError(error, `${this.config.host}:${this.config.port}`) ??
				error
			);
		}
	}

	/**
	 * Parse the headers that come with a listing. `references` holds Message-IDs, with
	 * the first being the thread root.
	 */
	private parseHeaders = async (
		headers: Buffer | undefined,
	): Promise<Pick<ImapMessage, "references" | "listId">> => {
		if (!headers) return {};

		// Raw header bytes are untrusted. simpleParser is tolerant but can still
		// throw on sufficiently broken input; a throw here would abort the whole
		// fetch batch. Missing references just means "no thread parent", so on any
		// parse failure treat the message as a thread root rather than crashing.
		const { simpleParser } = await import("mailparser");
		const parsed = await simpleParser(headers).catch(() => null);

		if (!parsed) return {};

		// mailparser returns references as string or array
		const references = [parsed.references ?? []].flat();
		return {
			references: references.length > 0 ? references : undefined,
			listId: extractListId(parsed),
		};
	};

	/**
	 * Convert ImapFlow envelope to our ImapEnvelope format
	 */
	private convertEnvelope = (
		envelope:
			| {
					date?: Date | string;
					subject?: string;
					from?: Array<{ name?: string; address?: string }>;
					sender?: Array<{ name?: string; address?: string }>;
					replyTo?: Array<{ name?: string; address?: string }>;
					to?: Array<{ name?: string; address?: string }>;
					cc?: Array<{ name?: string; address?: string }>;
					bcc?: Array<{ name?: string; address?: string }>;
					inReplyTo?: string;
					messageId?: string;
			  }
			| undefined,
	): ImapMessage["envelope"] => {
		// An absent ENVELOPE stays absent. Synthesising an empty one here made
		// every `if (!msg.envelope)` guard downstream unreachable, so a FETCH row
		// that carried no envelope was saved as a row with no sender, no subject
		// and no date, keyed by the `generated:` fallback — indistinguishable
		// from a real message. The field is optional on `ImapMessage` precisely
		// so callers can see the difference (issue #72).
		if (!envelope) return undefined;

		const convertAddresses = (
			addrs?: Array<{ name?: string; address?: string }>,
		): ImapAddress[] => {
			if (!addrs) return [];
			return addrs
				.filter((a) => a.address)
				.map((a) => {
					const [mailbox, host] = (a.address || "").split("@");
					return {
						name: a.name || undefined,
						mailbox: mailbox || "",
						host: host || "",
					};
				});
		};

		return {
			date: toIsoDateString(envelope.date),
			subject: envelope.subject ?? "",
			from: convertAddresses(envelope.from),
			sender: convertAddresses(envelope.sender),
			replyTo: convertAddresses(envelope.replyTo),
			to: convertAddresses(envelope.to),
			cc: convertAddresses(envelope.cc),
			bcc: convertAddresses(envelope.bcc),
			inReplyTo: envelope.inReplyTo ?? "",
			messageId: envelope.messageId ?? "",
		};
	};

	/** Add or remove one flag of one message in the mailbox that is open. */
	changeFlag = async (
		uid: number,
		flagName: string,
		operation: "add" | "remove",
	): Promise<void> => {
		this.ensureConnected();
		const { client, currentMailbox } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!currentMailbox) {
			throw new Error("No mailbox selected");
		}

		const store =
			operation === "add" ? client.messageFlagsAdd : client.messageFlagsRemove;
		await store.call(client, String(uid), [flagName], { uid: true });
		this.checkRefusal();

		// The search throws when the connection is lost, which a STORE doesn't. A
		// keyword is not checked further, because many servers keep none.
		const search = () => this.search([["UID", String(uid)]]);
		if (
			flagName !== MessageSystemFlag.Seen &&
			flagName !== MessageSystemFlag.Flagged
		) {
			await search();
			return;
		}

		// The flags of the mail itself decide, not the answer: imapflow answers `false`
		// for a refusal and for a lost connection alike, and a server answers OK for a
		// mail that has left the folder, or in a folder that is read-only for the
		// account.
		const served = await client.fetchOne(
			String(uid),
			{ uid: true, flags: true },
			{ uid: true },
		);
		const flags = served ? served.flags : undefined;
		if (flags) {
			if (flags.has(flagName) === (operation === "add")) {
				return;
			}
			throw new FlagRefusedError(currentMailbox, uid, flagName);
		}

		// A FETCH can leave out a mail that is there, and a search doesn't.
		if ((await search()).length === 0) {
			throw new MailLeftFolderError(currentMailbox, uid);
		}
		throw new Error(`No flags for uid ${uid} in this FETCH`);
	};

	/**
	 * Create a new mailbox.
	 *
	 * @param path - Full path of the mailbox to create (e.g., "Projects/ClientA")
	 * @returns Object with path and whether it was created (false if already exists)
	 */
	createMailbox = async (
		path: string,
	): Promise<{ path: string; created: boolean }> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		const result = await client.mailboxCreate(path);
		return {
			path: result.path,
			created: result.created ?? true,
		};
	};

	/**
	 * Delete a mailbox.
	 *
	 * @param path - Full path of the mailbox to delete
	 * @returns Object with the deleted path
	 */
	deleteMailbox = async (path: string): Promise<{ path: string }> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		// Cannot delete INBOX
		if (path.toUpperCase() === "INBOX") {
			throw new Error("Cannot delete INBOX");
		}

		// imapflow leaves the folder with a CLOSE where the server has no UNSELECT.
		if (this.currentMailbox === path) await this.closeBox();
		const result = await client.mailboxDelete(path);
		return { path: result.path };
	};

	/**
	 * Rename a mailbox.
	 *
	 * @param oldPath - Current path of the mailbox
	 * @param newPath - New path for the mailbox
	 * @returns Object with old and new paths
	 */
	renameMailbox = async (
		oldPath: string,
		newPath: string,
	): Promise<{ path: string; newPath: string }> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		// As in `deleteMailbox`.
		if (this.currentMailbox === oldPath) await this.closeBox();
		const result = await client.mailboxRename(oldPath, newPath);
		// `mailboxRename` resolves `undefined` when the connection is not
		// AUTHENTICATED or SELECTED — RENAME was never issued. Dereferencing it
		// raised a `TypeError` where the settle now reads the resolved path, and a
		// `TypeError` is not an outcome the rename settle can classify.
		if (!result) {
			throw new Error(
				`Rename of "${oldPath}" was not issued: the IMAP connection is not ready`,
			);
		}
		return {
			path: result.path,
			newPath: result.newPath,
		};
	};

	/**
	 * Subscribe to a mailbox.
	 *
	 * @param path - Full path of the mailbox to subscribe to
	 */
	subscribeMailbox = async (path: string): Promise<void> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		await client.mailboxSubscribe(path);
	};

	/**
	 * Unsubscribe from a mailbox.
	 *
	 * @param path - Full path of the mailbox to unsubscribe from
	 */
	unsubscribeMailbox = async (path: string): Promise<void> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		await client.mailboxUnsubscribe(path);
	};

	/**
	 * Whether an erase of `uids` takes other mail along. A server without UIDPLUS
	 * has only the plain EXPUNGE, which erases every mail marked \Deleted in the
	 * open mailbox, also what another mail program marked since it was opened.
	 */
	private erasesOthers = async (
		client: ImapFlow,
		uids: readonly number[],
	): Promise<boolean> => {
		if (client.capabilities.has("UIDPLUS")) return false;
		await this.refreshBox(client);
		const own = new Set(uids);
		return (await this.search(["DELETED"])).some((uid) => !own.has(uid));
	};

	/**
	 * Move messages to another mailbox.
	 * Uses ImapFlow's messageMove which wraps UID MOVE command.
	 * Returns mapping of source UIDs to destination UIDs from COPYUID response.
	 *
	 * @param uids - Array of message UIDs to move
	 * @param destination - Destination mailbox path
	 * @returns Object with destination path, uidValidity, and uidMap
	 */
	moveMessages = async (
		uids: number[],
		destination: string,
	): Promise<{
		destination: string;
		uidValidity: number;
		uidMap: Map<number, number>;
	}> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!this.currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) {
			return { destination, uidValidity: 0, uidMap: new Map() };
		}

		// A move that did nothing answers like one the server left out: unconfirmed.
		const isOneStep = client.capabilities.has("MOVE");
		if (!isOneStep && (await this.erasesOthers(client, uids))) {
			return { destination, uidValidity: 0, uidMap: new Map() };
		}

		const uidRange = uids.join(",");
		const result = isOneStep
			? await client.messageMove(uidRange, destination, { uid: true })
			: await this.copyAndErase(client, uidRange, destination);
		if (!result) {
			this.checkRefusal();
			return { destination, uidValidity: 0, uidMap: new Map() };
		}

		return {
			destination: result.destination,
			uidValidity: Number(result.uidValidity ?? 0),
			uidMap: result.uidMap ?? new Map(),
		};
	};

	moveOut = async (uids: UidSet, destination: string): Promise<boolean> => {
		this.ensureConnected();
		const { client, currentMailbox } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!currentMailbox) {
			throw new Error("No mailbox selected");
		}

		const uidSet = uids.join(",");
		if (client.capabilities.has("MOVE")) {
			const moved = await client.messageMove(uidSet, destination, {
				uid: true,
			});
			// As in `queryStatus`: a refusal and a lost socket give the same answer.
			if (!moved) this.checkRefusal();
			if (!moved && !client.usable) {
				throw new MailConnectionError(
					"network",
					`IMAP connection lost while the mail in ${currentMailbox} was moved to ${destination}`,
				);
			}
			return Boolean(moved);
		}

		const held = await this.search([["UID", uidSet]]);
		if (held.length === 0) return true;
		if (await this.erasesOthers(client, held)) {
			throw new OtherMailMarkedError(currentMailbox);
		}
		return Boolean(await this.copyAndErase(client, uidSet, destination));
	};

	/**
	 * Moves mail of the open folder on a server without MOVE. Not `messageMove`, which
	 * copies and erases too: its `false` does not tell a refused copy from a refused
	 * erase, and after that one another try would make a second copy.
	 */
	private copyAndErase = async (
		client: ImapFlow,
		uidSet: string,
		destination: string,
	) => {
		const brokenOff = (cause?: unknown) =>
			new MoveBrokenOffError(this.currentMailbox ?? "", destination, cause);
		const copied = await client.messageCopy(uidSet, destination, { uid: true });
		if (!copied && client.usable) {
			this.checkRefusal();
			return false;
		}
		if (!copied) throw brokenOff();
		const erased = await client
			.messageDelete(uidSet, { uid: true })
			.catch((error: unknown) => {
				throw brokenOff(error);
			});
		if (!erased) throw brokenOff();
		return copied;
	};

	/**
	 * Permanently delete messages (mark \Deleted + expunge).
	 * Uses ImapFlow's messageDelete which wraps STORE +FLAGS.SILENT \Deleted
	 * followed by UID EXPUNGE, or by EXPUNGE without UIDPLUS.
	 *
	 * @param uids - UIDs of the messages to delete
	 * @returns The UIDs that were deleted, and which of them were not marked before
	 */
	deleteMessages = async (uids: UidSet): Promise<ErasedMail> => {
		this.ensureConnected();
		const { client, currentMailbox } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		if (!currentMailbox) {
			throw new Error("No mailbox selected");
		}

		if (uids.length === 0) {
			return { erased: [], unmarked: [] };
		}

		await this.refreshBox(client);
		const uidSet = uids.join(",");
		const held = await this.search([["UID", uidSet]]);
		if (held.length === 0) return { erased: [], unmarked: [] };
		if (await this.erasesOthers(client, held)) {
			throw new OtherMailMarkedError(currentMailbox);
		}
		const unmarked = await this.search(["UNDELETED", ["UID", uidSet]]);

		// What the server still holds decides, not the answer: imapflow answers
		// `false` for a refusal and for a lost connection alike, and Dovecot
		// answers OK to an erase the folder's rights do not allow.
		await client.messageDelete(uidSet, { uid: true });
		const left = await this.search([["UID", uidSet]]);
		if (left.length > 0) throw new ExpungeRefusedError(currentMailbox);
		return { erased: held, unmarked };
	};

	/**
	 * Get mailbox status.
	 *
	 * Message/unseen counts come from the IMAP STATUS command (no SELECT). The
	 * \Deleted count is not part of imapflow's typed STATUS query (there is no
	 * IMAP4rev2 STATUS=DELETED in the API), so it is derived by selecting the
	 * mailbox read-only and running SEARCH \Deleted — a projection re-read from
	 * the server, never a locally computed value. A connection has one open
	 * mailbox, so two of these must not run at once on it.
	 *
	 * @param mailboxPath - Full path to the mailbox
	 * @returns Mailbox status including unseen and deleted counts
	 */
	getMailboxStatus = async (
		mailboxPath: string,
	): Promise<ImapMailboxStatus> => ({
		...statusOrThrow(await this.readMailboxStatus(mailboxPath), mailboxPath),
		deletedCount: await this.countDeleted(mailboxPath),
	});

	/**
	 * Take in what other sessions did to the open mailbox. Until then Dovecot
	 * answers STATUS and SEARCH with what this session last saw. Not CLOSE, which
	 * can erase mail marked \Deleted, and not imapflow's noop(), which hides a
	 * refusal.
	 */
	private refreshBox = async (client: ImapFlow): Promise<void> => {
		const refreshed = await (client as ImapFlow & ImapExec).exec("NOOP", []);
		refreshed.next();
		if (refreshed.response.command.toUpperCase() !== "OK") {
			throw new Error(
				`The mail server refused to refresh ${this.currentMailbox}`,
			);
		}
	};

	private queryStatus = async (mailboxPath: string, query: StatusQuery) => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		// RFC 3501 6.3.10: STATUS is no check for new mail in the open folder, and
		// an old count of 0 is enough to delete a folder that holds mail.
		if (this.currentMailbox === mailboxPath) await this.refreshBox(client);

		const status = await client.status(mailboxPath, query);
		// imapflow answers a server NO and a lost socket alike. Only a
		// connection still usable afterwards heard a refusal.
		if (status === false) this.checkRefusal();
		if (status === false && !client.usable) {
			throw new MailConnectionError(
				"network",
				`IMAP connection lost during STATUS of ${mailboxPath}`,
			);
		}
		return status;
	};

	readFolderIdentity = async (
		mailboxPath: string,
	): Promise<FolderIdentityRead> => {
		const status = await this.queryStatus(mailboxPath, {
			messages: true,
			uidValidity: true,
		});
		if (status === false) return { outcome: "Refused" };
		if (!status.uidValidity || status.messages === undefined) {
			return { outcome: "Incomplete" };
		}
		return {
			outcome: "Read",
			uidValidity: Number(status.uidValidity),
			messages: status.messages,
		};
	};

	readMailboxStatus = async (
		mailboxPath: string,
	): Promise<MailboxStatusRead> => {
		const status = await this.queryStatus(mailboxPath, SYNC_STATUS);
		if (status === false) return { outcome: "Refused" };
		return { outcome: "Read", status: toStatusReply(status) };
	};

	readListedStatuses = async (): Promise<Map<string, ImapStatusReply>> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		const { capabilities } = client;
		if (!capabilities.has("LIST-STATUS")) return new Map();
		const hasModseq =
			capabilities.has("CONDSTORE") || capabilities.has("QRESYNC");

		const statuses = new Map<string, ImapStatusReply>();
		for (const { path, status } of await client.list({
			statusQuery: SYNC_STATUS,
		})) {
			// As in `queryStatus`: the answer for the open folder can be old.
			if (path === this.currentMailbox) continue;
			// The server leaves out what it can't read, and a value that is
			// missing would read as 0.
			if (
				!status ||
				status.messages === undefined ||
				status.unseen === undefined ||
				status.uidNext === undefined ||
				status.uidValidity === undefined ||
				(hasModseq && status.highestModseq === undefined)
			) {
				continue;
			}
			statuses.set(path, toStatusReply(status));
		}
		return statuses;
	};

	/**
	 * Count messages flagged \Deleted but not yet expunged.
	 *
	 * Selects the mailbox read-only (no state change) and counts SEARCH \Deleted
	 * hits. Read-only SELECT is idempotent against an already-open mailbox.
	 */
	private countDeleted = async (mailboxPath: string): Promise<number> => {
		await this.openBox(mailboxPath, true);
		const deletedUids = await this.search(["DELETED"]);
		return deletedUids.length;
	};

	/**
	 * Append a message to a mailbox.
	 * Used primarily for testing to seed messages.
	 *
	 * @param mailbox - Mailbox path to append to
	 * @param message - RFC 822 message content
	 * @param flags - Optional flags to set on the message
	 * @returns Object with destination path, uidValidity, and uid of the appended message
	 */
	append = async (
		mailbox: string,
		message: string | Buffer,
		flags?: string[],
	): Promise<{
		destination: string;
		uidValidity: number;
		uid: number;
	}> => {
		this.ensureConnected();
		const { client } = this;

		if (!client) {
			throw new Error("Not connected to IMAP server");
		}

		const result = await client.append(mailbox, message, flags);

		// append returns false if the message could not be appended
		if (result === false) {
			throw new Error(`Failed to append message to ${mailbox}`);
		}

		return {
			destination: result.destination,
			uidValidity: Number(result.uidValidity ?? 0),
			uid: result.uid ?? 0,
		};
	};

	/**
	 * Ensure the connection is established
	 */
	private ensureConnected = (): void => {
		this.checkRefusal();
		if (!this.client || this._state !== "authenticated") {
			throw new Error("Not connected to IMAP server");
		}
	};
}

/**
 * Build the imapflow auth object from mail credentials.
 *
 * IMPORTANT: never include access-token values in error messages.
 */
const buildImapAuth = (
	user: string,
	credentials: MailCredentials,
): { user: string; pass: string } | { user: string; accessToken: string } => {
	if (credentials.kind === "password") {
		return { user, pass: credentials.password };
	}
	if (credentials.kind === "accessToken") {
		return { user, accessToken: credentials.accessToken };
	}
	// Exhaustiveness check — fails to compile if a new credential kind is added
	// without handling it here.
	const _exhaustive: never = credentials;
	throw new Error(`Unknown credential kind: ${JSON.stringify(_exhaustive)}`);
};

/**
 * The server's own words for the failure: the text of the tagged NO/BAD, which
 * imapflow hangs off the error as `responseText`. It is the server's side of
 * the exchange only — never the command we sent, so no credential can ride out
 * on it. "SmtpClientAuthentication is disabled" and "User is authenticated but
 * not connected" arrive this way, and neither is fixed by re-authenticating, so
 * dropping the text leaves the account card telling the user to do the one
 * thing that cannot help.
 */
export const serverResponseText = (error: Error): string => {
	const text = (error as { responseText?: unknown }).responseText;
	return typeof text === "string" ? text.trim() : "";
};

/** The server takes no login right now, which says nothing about the credentials. */
class LoginUnavailableError extends MailConnectionError {
	constructor(message: string) {
		super("network", message);
	}
}

/** The account needs STARTTLS. The server doesn't have it, or can't do it right now: imapflow doesn't say which. */
class StartTlsMissingError extends MailConnectionError {
	constructor() {
		super(
			"network",
			"The incoming mail server doesn't offer STARTTLS, or can't use it right now, so this account did not sign in. If this keeps happening, choose another security for that server in Settings → Accounts, such as TLS, and check its port too.",
		);
	}
}

/** What imapflow says when STARTTLS is required and the server doesn't offer it or refuses it. */
const STARTTLS_MISSING_MESSAGES = new Set([
	"Server does not support STARTTLS",
	"STARTTLS is not possible after a PREAUTH greeting",
]);

/** The codes of RFC 5530 for a no that is about the server, not the credentials. */
const LOGIN_UNAVAILABLE_CODES = new Set(["UNAVAILABLE", "INUSE", "SERVERBUG"]);

/**
 * The codes of RFC 5530 for a limit, when they answer a login. Later in a session they
 * are about one command: OVERQUOTA to an APPEND says that the mailbox is full.
 */
const LOGIN_LIMIT_CODES = new Set(["LIMIT", "OVERQUOTA"]);

/** How a server says it without a code, or with one that means something else. */
const LIMIT_WORDS =
	/exceeded (command or )?bandwidth limits|too many simultaneous connections/i;

/** What the server said in the BYE that ends the session, in the shape of an error. */
const byeOf = (client: ImapFlow): { reason: unknown } => ({
	reason: Reflect.get(client, "byeReason"),
});

/**
 * A refusal for now in the NO or BAD to a command, or in a BYE. ETHROTTLE is how
 * imapflow marks one that comes with a time to wait.
 */
const refusalForNow = (answer: unknown): RefusedForNowError | null => {
	if (!(answer instanceof Object)) return null;
	const { code, responseText, reason } = answer as Record<string, unknown>;
	const said = [responseText, reason].filter(Boolean).join(" ");
	return code === "ETHROTTLE" || LIMIT_WORDS.test(said)
		? new RefusedForNowError(said)
		: null;
};

/**
 * Classify a raw IMAP error into a MailConnectionError, or return null if
 * the error is not recognisable (let it bubble as-is).
 *
 * IMPORTANT: never include access-token values in error messages.
 */
const classifyImapError = (
	error: unknown,
	endpoint?: string,
): MailConnectionError | null => {
	if (!(error instanceof Error)) {
		return null;
	}

	const msg = error.message;
	const code = (error as NodeJS.ErrnoException).code ?? "";

	if (STARTTLS_MISSING_MESSAGES.has(msg)) return new StartTlsMissingError();
	const refusal = refusalForNow(error);
	if (refusal) return refusal;

	// Authentication failures
	if (
		msg.includes("Invalid credentials") ||
		msg.includes("Authentication failed") ||
		msg.includes("AUTHENTICATIONFAILED") ||
		msg.includes("AUTHENTICATE") ||
		(error as { authenticationFailed?: boolean }).authenticationFailed === true
	) {
		const serverText = serverResponseText(error);
		const { serverResponseCode = "" } = error as {
			serverResponseCode?: string;
		};
		if (LOGIN_LIMIT_CODES.has(serverResponseCode)) {
			return new RefusedForNowError(serverText);
		}
		if (LOGIN_UNAVAILABLE_CODES.has(serverResponseCode)) {
			return new LoginUnavailableError(
				`The IMAP server takes no login right now: [${serverResponseCode}] ${serverText}`.trim(),
			);
		}
		return Object.assign(
			new MailConnectionError(
				"auth",
				serverText
					? `IMAP authentication failed: ${serverText}`
					: "IMAP authentication failed",
			),
			{ responseText: serverText },
		);
	}

	// Network-level failures — NEVER include the original message as it may
	// echo back tokens in some server implementations. The endpoint (host:port)
	// is safe and makes DNS/connect failures self-describing.
	if (
		code === "ECONNREFUSED" ||
		code === "ETIMEDOUT" ||
		code === "ENOTFOUND" ||
		code === "ECONNRESET" ||
		code === "EHOSTUNREACH" ||
		// imapflow raises these when the socket is gone mid-command.
		code === "EConnectionClosed" ||
		code === "NoConnection"
	) {
		const where = endpoint ? ` (${endpoint})` : "";
		return new MailConnectionError(
			"network",
			`IMAP connection failed: ${code}${where}`,
		);
	}

	return null;
};
