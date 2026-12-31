import { Readable } from "node:stream";
import { domainToASCII } from "node:url";
import { simpleParser } from "mailparser";
import { isNoSelect } from "../attribute-mapper.js";
import { extractListId } from "../filters/list-id.js";
import { statusOrThrow } from "../mailbox-status.js";
import type {
	ErasedMail,
	FlatMailboxInfo,
	FolderIdentityRead,
	IImapConnection,
	ImapAddress,
	ImapBodyStructure,
	ImapBoxStatus,
	ImapChange,
	ImapChanges,
	ImapConnectionState,
	ImapEnvelopeSnapshot,
	ImapMailboxStatus,
	ImapMessage,
	ImapNamespaces,
	ImapStatusReply,
	MailboxStatusRead,
	UidSet,
} from "../types.js";
import {
	FETCHED_PIECE_BYTES,
	FlagRefusedError,
	MailCutOffError,
	MailLeftFolderError,
	OtherMailMarkedError,
} from "../types.js";

interface StoredMessage {
	raw: Buffer;
	flags: Set<string>;
	modseq: bigint;
	internalDate: Date;
	/**
	 * What BODYSTRUCTURE answers; read off the top-level headers when unset,
	 * and left out of the FETCH row when `null`.
	 */
	bodyStructure?: ImapBodyStructure | null;
}

interface Folder {
	uidValidity: number;
	uidNext: number;
	highestModseq: bigint;
	attributes: string[];
	subscribed: boolean;
	messages: Map<number, StoredMessage>;
}

export type FakeImapVerb =
	| "NAMESPACE"
	| "LIST"
	| "STATUS"
	| "SELECT"
	| "EXAMINE"
	| "CLOSE"
	| "SEARCH"
	| "FETCH"
	| "BODY"
	| "STORE"
	| "MOVE"
	| "EXPUNGE"
	| "CREATE"
	| "RENAME"
	| "DELETE"
	| "SUBSCRIBE"
	| "UNSUBSCRIBE"
	| "APPEND";

/** An error shaped the way ImapFlow reports a tagged NO from the server. */
export const imapError = (code: string, text: string): Error =>
	Object.assign(new Error(`Command failed: [${code}] ${text}`), {
		serverResponseCode: code,
		responseText: text,
	});

const nonexistent = (path: string): Error =>
	imapError("NONEXISTENT", `Mailbox doesn't exist: ${path}`);

export const eml = (headers: Record<string, string>, body = "body"): Buffer =>
	Buffer.from(
		[
			...Object.entries({
				From: "Sender <sender@example.com>",
				To: "me@example.com",
				Subject: "Hello",
				"Content-Type": "text/plain",
				...headers,
			})
				.filter(([, value]) => value !== "")
				.map(([name, value]) => `${name}: ${value}`),
			"",
			body,
		].join("\r\n"),
	);

const toAddresses = (
	value: { value: Array<{ name?: string; address?: string }> } | undefined,
): ImapAddress[] =>
	(value?.value ?? [])
		.filter((entry) => entry.address)
		.map((entry) => {
			const [mailbox, host = ""] = (entry.address ?? "").split("@");
			// A server answers the domain as the header spells it; mailparser decodes it.
			return {
				name: entry.name || undefined,
				mailbox,
				host: domainToASCII(host),
			};
		});

const single = <T>(value: T | T[] | undefined): T | undefined =>
	Array.isArray(value) ? value[0] : value;

const messageIdOf = (raw: Buffer): string =>
	/^Message-ID:\s*(.+?)\s*$/im.exec(raw.toString("utf8"))?.[1] ?? "";

const UID_RANGE = /^(\d+)(?::(\d+|\*))?$/;

/** Whether `uid` is in an IMAP sequence set such as `3`, `1,4` or `2:*`. */
const inUidSet = (set: string, uid: number, highest: number): boolean =>
	set.split(",").some((part) => {
		const match = UID_RANGE.exec(part);
		if (!match) throw new Error(`the fake server cannot read UID set ${set}`);
		const from = Number(match[1]);
		const to =
			match[2] === undefined
				? from
				: match[2] === "*"
					? Math.max(highest, from)
					: Number(match[2]);
		return uid >= Math.min(from, to) && uid <= Math.max(from, to);
	});

/**
 * An IMAP server held in memory, behind the same connection port the imapflow
 * adapter implements. It refuses what a server refuses: a folder that does not
 * exist is `NONEXISTENT`, a transfer or APPEND to one is `TRYCREATE`, and a
 * SEARCH it does not model throws rather than matching everything. FETCH rows
 * are derived from the raw bytes the way the adapter derives them. `log`
 * records every command that would reach the wire.
 */
export class FakeImapServer {
	private readonly folders = new Map<string, Folder>();
	private modseq = 2n;
	private nextUidValidity = 1000;
	private readonly startedAt = Date.now();
	readonly log: string[] = [];
	readonly failNext: Partial<Record<FakeImapVerb, Error>> = {};
	readonly ignoreNext = new Set<FakeImapVerb>();
	/** The connection drops at the next one of these. */
	readonly dropNext = new Set<FakeImapVerb>();
	drops = 0;
	/** What another client does just before the server gets a command, once, by the line `log` has for it. */
	readonly justBefore = new Map<string, () => void>();
	/** UIDs the client library drops from the next FETCH, as it does a row without an INTERNALDATE. */
	readonly dropsFromNextFetch = new Set<number>();
	/** Folders the server LISTs but answers NO to STATUS on, as a shared folder without read rights does. */
	readonly refusesStatus = new Set<string>();
	/** Folders the server holds but leaves out of LIST, as a folder without lookup rights is. */
	readonly hiddenFromList = new Set<string>();
	condstore = true;
	/** Whether one LIST can also answer the STATUS of the folders (RFC 5819). */
	listStatus = false;
	/** The time zone in which this server counts its days, in hours from UTC. */
	zoneHours = 0;
	uidplus = true;
	namespacePrefix = "";
	connections = 0;
	host = "imap.example.com";
	onFetchBody: (uid: number) => Promise<void> = async () => {};

	addFolder(
		path: string,
		options: { attributes?: string[]; uidValidity?: number } = {},
	): void {
		if (this.folders.has(path)) throw new Error(`${path} already exists`);
		this.folders.set(path, {
			uidValidity: options.uidValidity ?? 7,
			uidNext: 1,
			highestModseq: 1n,
			attributes: options.attributes ?? [],
			subscribed: true,
			messages: new Map(),
		});
	}

	hasFolder(path: string): boolean {
		return this.folders.has(path);
	}

	/** Another client deleted the folder. */
	removeFolder(path: string): void {
		if (!this.folders.delete(path)) throw nonexistent(path);
	}

	isSubscribed(path: string): boolean {
		return this.folder(path).subscribed;
	}

	folder(path: string): Folder {
		const folder = this.folders.get(path);
		if (!folder) throw nonexistent(path);
		return folder;
	}

	paths(): string[] {
		return [...this.folders.keys()];
	}

	deliver(
		path: string,
		raw: Buffer,
		options: {
			flags?: string[];
			uid?: number;
			bodyStructure?: ImapBodyStructure | null;
			internalDate?: Date;
		} = {},
	): number {
		const folder = this.folder(path);
		const uid = options.uid ?? folder.uidNext;
		if (folder.messages.has(uid))
			throw new Error(`uid ${uid} is taken in ${path}`);
		folder.uidNext = Math.max(folder.uidNext, uid + 1);
		folder.messages.set(uid, {
			raw,
			flags: new Set(options.flags ?? []),
			modseq: this.bumpModseq(folder),
			internalDate:
				options.internalDate ?? new Date(this.startedAt + uid * 1000),
			bodyStructure: options.bodyStructure,
		});
		return uid;
	}

	/** Another client expunged the message. */
	expunge(path: string, uid: number): void {
		const folder = this.folder(path);
		if (!folder.messages.delete(uid)) {
			throw new Error(`no uid ${uid} in ${path}`);
		}
		this.bumpModseq(folder);
	}

	/** Another client expunged everything in the folder. */
	empty(path: string): void {
		const folder = this.folder(path);
		folder.messages.clear();
		this.bumpModseq(folder);
	}

	/** One STORE from another client: every message it touches shares the new mod-sequence. */
	store(path: string, uids: number[], flags: string[]): void {
		const modseq = this.bumpModseq(this.folder(path));
		for (const uid of uids) {
			const message = this.folder(path).messages.get(uid);
			if (!message) throw new Error(`no uid ${uid} in ${path}`);
			message.flags = new Set(flags);
			message.modseq = modseq;
		}
	}

	/** The server renumbered the folder: a new UIDVALIDITY, UIDs from 1. */
	renumber(path: string, uidValidity: number): void {
		const folder = this.folder(path);
		const messages = [...folder.messages.values()];
		folder.uidValidity = uidValidity;
		folder.messages = new Map(messages.map((message, i) => [i + 1, message]));
		folder.uidNext = messages.length + 1;
	}

	flagsOf(path: string, uid: number): string[] {
		return [...(this.folder(path).messages.get(uid)?.flags ?? [])].sort();
	}

	uids(path: string, messageIdHeader?: string): number[] {
		return [...this.folder(path).messages]
			.filter(
				([, message]) =>
					messageIdHeader === undefined ||
					messageIdOf(message.raw) === messageIdHeader,
			)
			.map(([uid]) => uid);
	}

	/** What the server holds in a folder, as another client would read it. */
	messages(path: string): Array<{
		uid: number;
		messageIdHeader: string;
		flags: string[];
		raw: Buffer;
	}> {
		return [...this.folder(path).messages].map(([uid, message]) => ({
			uid,
			messageIdHeader: messageIdOf(message.raw),
			flags: [...message.flags].sort(),
			raw: message.raw,
		}));
	}

	/** The server changed UIDVALIDITY without renumbering what it serves. 0 is a server that leaves it out. */
	setUidValidity(path: string, uidValidity: number): void {
		this.folder(path).uidValidity = uidValidity;
	}

	uidValidityOf(path: string): number {
		return this.folder(path).uidValidity;
	}

	highestModseq(path: string): bigint {
		return this.folder(path).highestModseq;
	}

	/** Every change to a folder, an expunge included, moves its HIGHESTMODSEQ. */
	bumpModseq(folder: Folder): bigint {
		folder.highestModseq = this.modseq++;
		return folder.highestModseq;
	}

	commands(verb: FakeImapVerb): string[] {
		return this.log.filter((line) => line.startsWith(`${verb} `));
	}

	run(verb: FakeImapVerb, detail: string): void {
		const command = `${verb} ${detail}`;
		this.log.push(command);
		const meanwhile = this.justBefore.get(command);
		this.justBefore.delete(command);
		meanwhile?.();
		if (this.dropNext.delete(verb)) {
			this.drops += 1;
			throw new Error("Connection not available");
		}
		const failure = this.failNext[verb];
		if (failure) {
			delete this.failNext[verb];
			throw failure;
		}
	}

	createFolder(path: string): boolean {
		if (this.folders.has(path)) return false;
		this.nextUidValidity += 1;
		this.addFolder(path, { uidValidity: this.nextUidValidity });
		return true;
	}

	renameFolder(oldPath: string, newPath: string): void {
		this.folder(oldPath);
		if (this.folders.has(newPath)) {
			throw imapError("ALREADYEXISTS", `Mailbox already exists: ${newPath}`);
		}
		for (const [path, folder] of [...this.folders]) {
			if (path !== oldPath && !path.startsWith(`${oldPath}/`)) continue;
			this.folders.delete(path);
			this.folders.set(newPath + path.slice(oldPath.length), folder);
		}
	}

	deleteFolder(path: string): void {
		if (path === "INBOX") throw imapError("CANNOT", "Cannot delete INBOX");
		this.folder(path);
		for (const key of [...this.folders.keys()]) {
			if (key === path || key.startsWith(`${path}/`)) this.folders.delete(key);
		}
	}

	connection(): FakeImapConnection {
		this.connections += 1;
		return new FakeImapConnection(this);
	}
}

export class FakeImapConnection implements IImapConnection {
	readonly state: ImapConnectionState = "authenticated";
	private selected: string | null = null;
	private selectedReadOnly = true;

	readonly host: string;
	private readonly drops: number;

	constructor(private readonly server: FakeImapServer) {
		this.host = server.host;
		this.drops = server.drops;
	}

	get isConnected(): boolean {
		return this.drops === this.server.drops;
	}

	private open(): Folder {
		if (this.selected === null) throw new Error("No mailbox selected");
		return this.server.folder(this.selected);
	}

	private writable(): Folder {
		const folder = this.open();
		if (this.selectedReadOnly) {
			throw imapError("READ-ONLY", `Mailbox is read-only: ${this.selected}`);
		}
		return folder;
	}

	private uidList = (uids: UidSet): string => uids.join(",");

	private held = ({ messages }: Folder, uids: UidSet): number[] => {
		const uidSet = this.uidList(uids);
		return [...messages.keys()].filter((uid) => inUidSet(uidSet, uid, uid));
	};

	connect = async (): Promise<void> => {};
	disconnect = async (): Promise<void> => {};

	getNamespaces = async (): Promise<ImapNamespaces> => {
		this.server.run("NAMESPACE", "");
		return {
			personal: [{ prefix: this.server.namespacePrefix, delimiter: "/" }],
			other: [],
			shared: [],
		};
	};

	listMailboxes = async (): Promise<FlatMailboxInfo[]> => {
		this.server.run("LIST", "");
		const listed = this.server
			.paths()
			.filter((path) => !this.server.hiddenFromList.has(path));
		return listed.map((fullPath) => {
			const separator = fullPath.lastIndexOf("/");
			return {
				fullPath,
				name: separator === -1 ? fullPath : fullPath.slice(separator + 1),
				delimiter: "/",
				attributes: this.server.folder(fullPath).attributes,
				parentPath: separator === -1 ? null : fullPath.slice(0, separator),
			};
		});
	};

	openBox = async (path: string, readOnly = true): Promise<ImapBoxStatus> => {
		this.server.run(readOnly ? "EXAMINE" : "SELECT", path);
		if (!this.server.hasFolder(path)) {
			throw Object.assign(nonexistent(path), { mailboxMissing: true });
		}
		const folder = this.server.folder(path);
		this.selected = path;
		this.selectedReadOnly = readOnly;
		return {
			name: path,
			readOnly,
			uidvalidity: folder.uidValidity,
			uidnext: folder.uidNext,
			flags: [],
			permFlags: [],
			persistentUIDs: true,
			messages: { total: folder.messages.size, new: 0 },
			newKeywords: false,
		};
	};

	closeBox = async (): Promise<void> => {
		this.server.run("CLOSE", `${this.selected}`);
		this.selected = null;
	};

	search = async (criteria: unknown[]): Promise<number[]> => {
		this.server.run("SEARCH", `${this.selected} ${JSON.stringify(criteria)}`);
		return this.find(criteria);
	};

	private find = (criteria: unknown[]): number[] => {
		const folder = this.open();
		const undeleted = criteria.length > 1 && criteria[0] === "UNDELETED";
		const rest = undeleted ? criteria.slice(1) : criteria;
		const all = [...folder.messages.keys()].filter(
			(uid) => !undeleted || !folder.messages.get(uid)?.flags.has("\\Deleted"),
		);
		const [first] = rest;
		if (first === "UNSEEN" || first === "FLAGGED") {
			const marked = all.filter((uid) => {
				const flags = folder.messages.get(uid)?.flags;
				return first === "UNSEEN"
					? !flags?.has("\\Seen")
					: flags?.has("\\Flagged");
			});
			if (rest.length === 1) return marked;
			const others = new Set(this.find(rest.slice(1)));
			return marked.filter((uid) => others.has(uid));
		}
		if (rest.length === 1 && first === "ALL") return all;
		if (
			rest.length === 1 &&
			Array.isArray(first) &&
			first.length === 2 &&
			first[0] === "UID"
		) {
			const highest = Math.max(0, ...folder.messages.keys());
			return all.filter((uid) => inUidSet(String(first[1]), uid, highest));
		}
		if (
			rest.length === 1 &&
			Array.isArray(first) &&
			first.length === 3 &&
			first[0] === "HEADER" &&
			String(first[1]).toLowerCase() === "message-id"
		) {
			return all.filter(
				(uid) =>
					messageIdOf(folder.messages.get(uid)?.raw ?? Buffer.alloc(0)) ===
					first[2],
			);
		}
		if (rest.length === 1 && Array.isArray(first) && first[0] === "SINCE") {
			// IMAP only compares the day, in the time zone of the server.
			const since = new Date(first[1]).setUTCHours(0, 0, 0, 0);
			const zone = this.server.zoneHours * 60 * 60 * 1000;
			return all.filter(
				(uid) => Number(folder.messages.get(uid)?.internalDate) + zone >= since,
			);
		}
		const [since, before] = rest;
		if (
			rest.length === 2 &&
			Array.isArray(since) &&
			Array.isArray(before) &&
			since[0] === "SEQ" &&
			before[0] === "BEFORE"
		) {
			const inOrder = all.toSorted((a, b) => a - b);
			return inOrder.filter((uid, at) => {
				const day = folder.messages.get(uid)?.internalDate;
				return (
					day !== undefined &&
					day < before[1] &&
					inUidSet(String(since[1]), at + 1, inOrder.length)
				);
			});
		}
		if (
			rest.length === 2 &&
			Array.isArray(since) &&
			Array.isArray(before) &&
			since[0] === "SINCE" &&
			before[0] === "BEFORE"
		) {
			return all.filter((uid) => {
				const day = folder.messages.get(uid)?.internalDate;
				return day !== undefined && day >= since[1] && day < before[1];
			});
		}
		throw new Error(
			`the fake server does not answer SEARCH ${JSON.stringify(criteria)}`,
		);
	};

	private toImapMessage = async (
		uid: number,
		stored: StoredMessage,
	): Promise<ImapMessage> => {
		// A server answers ENVELOPE from the headers, whatever the body holds.
		const headersEnd = stored.raw.indexOf("\r\n\r\n") + 4;
		const parsed = await simpleParser(
			headersEnd < 4 ? stored.raw : stored.raw.subarray(0, headersEnd),
		);
		const header = (name: string): string => {
			const value = parsed.headers.get(name);
			return typeof value === "string" ? value : "";
		};
		const contentType = single(parsed.headers.get("content-type")) as
			| { value: string; params?: Record<string, string> }
			| undefined;
		const headerStructure: ImapBodyStructure = {
			type: contentType?.value ?? "text/plain",
			parameters: contentType?.params,
			encoding: header("content-transfer-encoding") || "7bit",
			size: stored.raw.length,
		};
		const references = parsed.references;
		return {
			uid,
			seq: uid,
			flags: [...stored.flags],
			internalDate: stored.internalDate,
			size: stored.raw.length,
			envelope: {
				date: parsed.date?.toISOString() ?? "",
				subject: parsed.subject ?? "",
				from: toAddresses(single(parsed.from)),
				sender: toAddresses(single(parsed.from)),
				replyTo: toAddresses(single(parsed.replyTo)),
				to: toAddresses(single(parsed.to)),
				cc: toAddresses(single(parsed.cc)),
				bcc: [],
				inReplyTo: header("in-reply-to"),
				messageId: header("message-id"),
			},
			references:
				references === undefined
					? undefined
					: Array.isArray(references)
						? references
						: [references],
			listId: extractListId(parsed),
			...(stored.bodyStructure === null
				? {}
				: { bodyStructure: stored.bodyStructure ?? headerStructure }),
			...(this.server.condstore ? { modseq: stored.modseq.toString() } : {}),
		};
	};

	private fetchRows = async (uids: number[]): Promise<ImapMessage[]> => {
		const folder = this.open();
		const rows: ImapMessage[] = [];
		for (const uid of uids) {
			const stored = folder.messages.get(uid);
			if (stored) rows.push(await this.toImapMessage(uid, stored));
		}
		return rows;
	};

	fetchMessages = async (uids: number[]): Promise<ImapMessage[]> => {
		this.server.run("FETCH", `${this.selected} ${this.uidList(uids)}`);
		const { dropsFromNextFetch } = this.server;
		return this.fetchRows(
			uids.filter((uid) => !dropsFromNextFetch.delete(uid)),
		);
	};

	supportsCondstore = (): boolean => this.server.condstore;

	fetchChangedSince = async (sinceModseq: bigint): Promise<ImapChanges> => {
		this.server.run(
			"FETCH",
			`${this.selected} 1:* CHANGEDSINCE ${sinceModseq}`,
		);
		if (!this.server.condstore) {
			throw new Error("CHANGEDSINCE requires CONDSTORE");
		}
		const folder = this.open();
		const changes: ImapChange[] = [];
		let complete = true;
		for (const [uid, stored] of folder.messages) {
			if (stored.modseq <= sinceModseq) continue;
			if (this.server.dropsFromNextFetch.delete(uid)) {
				complete = false;
				continue;
			}
			changes.push({ uid, modseq: stored.modseq.toString() });
		}
		return { changes, complete };
	};

	fetchFlags = async (uids: number[]) => {
		this.server.run("FETCH", `${this.selected} ${this.uidList(uids)} FLAGS`);
		if (uids.includes(0)) throw new Error("BAD Invalid UID set");
		const { messages } = this.open();
		return uids.flatMap((uid) => {
			const stored = messages.get(uid);
			return stored ? [{ uid, flags: [...stored.flags] }] : [];
		});
	};

	fetchEnvelopeSnapshots = async (
		uids: number[],
	): Promise<ImapEnvelopeSnapshot[]> => {
		this.server.run("FETCH", `${this.selected} ${this.uidList(uids)} ENVELOPE`);
		const rows = await this.fetchRows(uids);
		return rows.map(({ uid, envelope, internalDate, size }) => ({
			uid,
			envelope,
			internalDate,
			size,
		}));
	};

	fetchMessageBody = async (uid: number): Promise<Buffer | null> => {
		this.server.run("BODY", `${this.selected} ${uid}`);
		await this.server.onFetchBody(uid);
		return this.open().messages.get(uid)?.raw ?? null;
	};

	openMessageBody = async (uid: number): Promise<Readable | null> => {
		this.server.run("BODY", `${this.selected} ${uid} in pieces`);
		const folder = this.open();
		const raw = folder.messages.get(uid)?.raw;
		if (!raw) return null;
		const { server } = this;
		const pieces = async function* (): AsyncGenerator<Buffer> {
			for (let at = 0; at < raw.length; at += FETCHED_PIECE_BYTES) {
				await server.onFetchBody(uid);
				if (folder.messages.get(uid)?.raw !== raw)
					throw new MailCutOffError(uid);
				yield raw.subarray(at, at + FETCHED_PIECE_BYTES);
			}
		};
		return Readable.from(pieces(), { objectMode: false });
	};

	async *fetchMessageBodies(
		uids: number[],
	): AsyncGenerator<{ uid: number; source: Buffer }> {
		this.server.run("BODY", `${this.selected} ${this.uidList(uids)}`);
		const folder = this.open();
		for (const uid of uids) {
			const stored = folder.messages.get(uid);
			if (stored) yield { uid, source: stored.raw };
		}
	}

	changeFlag = async (
		uid: number,
		flagName: string,
		operation: "add" | "remove",
	): Promise<void> => {
		const { selected } = this;
		this.server.run(
			"STORE",
			`${selected} ${uid} ${operation === "add" ? "+" : "-"}${flagName}`,
		);
		if (this.server.ignoreNext.delete("STORE")) {
			throw new FlagRefusedError(`${selected}`, uid, flagName);
		}
		const folder = this.writable();
		const stored = folder.messages.get(uid);
		const isChecked = flagName === "\\Seen" || flagName === "\\Flagged";
		if (!stored) {
			if (!isChecked) return;
			throw new MailLeftFolderError(`${selected}`, uid);
		}
		// As on Dovecot, a STORE that changes nothing leaves the mod-sequences alone.
		if (stored.flags.has(flagName) !== (operation === "add")) {
			if (operation === "add") stored.flags.add(flagName);
			else stored.flags.delete(flagName);
			stored.modseq = this.server.bumpModseq(folder);
		}
	};

	createMailbox = async (
		path: string,
	): Promise<{ path: string; created: boolean }> => {
		const resolved = this.server.namespacePrefix + path;
		this.server.run("CREATE", resolved);
		return { path: resolved, created: this.server.createFolder(resolved) };
	};

	deleteMailbox = async (path: string): Promise<{ path: string }> => {
		this.server.run("DELETE", path);
		this.server.deleteFolder(path);
		return { path };
	};

	renameMailbox = async (
		oldPath: string,
		requested: string,
	): Promise<{ path: string; newPath: string }> => {
		const newPath = this.server.namespacePrefix + requested;
		this.server.run("RENAME", `${oldPath} ${newPath}`);
		this.server.renameFolder(oldPath, newPath);
		return { path: oldPath, newPath };
	};

	subscribeMailbox = async (path: string): Promise<void> => {
		this.server.run("SUBSCRIBE", path);
		this.server.folder(path).subscribed = true;
	};

	unsubscribeMailbox = async (path: string): Promise<void> => {
		this.server.run("UNSUBSCRIBE", path);
		this.server.folder(path).subscribed = false;
	};

	private transfer = (uids: UidSet, destination: string) => {
		this.server.run(
			"MOVE",
			`${this.selected} ${this.uidList(uids)} ${destination}`,
		);
		if (!this.server.hasFolder(destination)) {
			throw imapError("TRYCREATE", `Mailbox doesn't exist: ${destination}`);
		}
		const target = this.server.folder(destination);
		const uidMap = new Map<number, number>();
		if (this.server.ignoreNext.delete("MOVE")) {
			return { destination, uidValidity: target.uidValidity, uidMap };
		}
		const source = this.writable();
		for (const uid of this.held(source, uids)) {
			const stored = source.messages.get(uid);
			if (!stored) continue;
			const next = target.uidNext++;
			target.messages.set(next, {
				...stored,
				flags: new Set(stored.flags),
				modseq: this.server.bumpModseq(target),
			});
			source.messages.delete(uid);
			this.server.bumpModseq(source);
			if (this.server.uidplus) uidMap.set(uid, next);
		}
		return { destination, uidValidity: target.uidValidity, uidMap };
	};

	moveMessages = async (uids: number[], destination: string) =>
		this.transfer(uids, destination);

	moveOut = async (uids: UidSet, destination: string): Promise<boolean> => {
		try {
			this.transfer(uids, destination);
			return true;
		} catch (error) {
			if (error instanceof Error && "serverResponseCode" in error) return false;
			throw error;
		}
	};

	deleteMessages = async (uids: UidSet): Promise<ErasedMail> => {
		if (uids.length === 0) return { erased: [], unmarked: [] };
		this.server.run("EXPUNGE", `${this.selected} ${this.uidList(uids)}`);
		const folder = this.writable();
		const erased = this.held(folder, uids);
		if (
			!this.server.uidplus &&
			[...folder.messages].some(
				([uid, { flags }]) => flags.has("\\Deleted") && !erased.includes(uid),
			)
		) {
			throw new OtherMailMarkedError(`${this.selected}`);
		}
		const unmarked = erased.filter(
			(uid) => !folder.messages.get(uid)?.flags.has("\\Deleted"),
		);
		for (const uid of erased) {
			folder.messages.delete(uid);
			this.server.bumpModseq(folder);
		}
		return { erased, unmarked };
	};

	getMailboxStatus = async (path: string): Promise<ImapMailboxStatus> => ({
		...statusOrThrow(await this.readMailboxStatus(path), path),
		deletedCount: [...this.server.folder(path).messages.values()].filter(
			({ flags }) => flags.has("\\Deleted"),
		).length,
	});

	readFolderIdentity = async (path: string): Promise<FolderIdentityRead> => {
		const read = await this.readMailboxStatus(path);
		if (read.outcome === "Refused") return read;
		const { uidValidity, messages } = read.status;
		if (uidValidity === 0) return { outcome: "Incomplete" };
		return { outcome: "Read", uidValidity, messages };
	};

	readMailboxStatus = async (path: string): Promise<MailboxStatusRead> => {
		this.server.run("STATUS", path);
		if (!this.server.hasFolder(path)) {
			throw Object.assign(new Error(`Mailbox doesn't exist: ${path}`), {
				code: "NotFound",
			});
		}
		if (this.server.refusesStatus.has(path)) return { outcome: "Refused" };
		return { outcome: "Read", status: this.statusOf(path) };
	};

	readListedStatuses = async (): Promise<Map<string, ImapStatusReply>> => {
		if (!this.server.listStatus) return new Map();
		this.server.run("LIST", "STATUS");
		return new Map(
			this.server
				.paths()
				.filter(
					(path) =>
						path !== this.selected &&
						!this.server.hiddenFromList.has(path) &&
						!this.server.refusesStatus.has(path) &&
						!isNoSelect(this.server.folder(path).attributes),
				)
				.map((path) => [path, this.statusOf(path)]),
		);
	};

	private statusOf = (path: string): ImapStatusReply => {
		const folder = this.server.folder(path);
		const messages = [...folder.messages.values()];
		return {
			messages: messages.length,
			recent: 0,
			unseen: messages.filter((message) => !message.flags.has("\\Seen")).length,
			uidNext: folder.uidNext,
			uidValidity: folder.uidValidity,
			highestModseq: this.server.condstore
				? folder.highestModseq.toString()
				: "0",
		};
	};

	append = async (
		mailbox: string,
		message: string | Buffer,
		flags: string[] = [],
	): Promise<{ destination: string; uidValidity: number; uid: number }> => {
		this.server.run("APPEND", mailbox);
		if (!this.server.hasFolder(mailbox)) {
			throw imapError("TRYCREATE", `Mailbox doesn't exist: ${mailbox}`);
		}
		const uid = this.server.deliver(
			mailbox,
			Buffer.isBuffer(message) ? message : Buffer.from(message),
			{ flags },
		);
		return {
			destination: mailbox,
			uidValidity: this.server.folder(mailbox).uidValidity,
			uid,
		};
	};
}
