import assert from "node:assert";
import { once } from "node:events";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import {
	convertSearchCriteria,
	ImapFlowConnection,
	toInternalDate,
	toIsoDateString,
} from "./imapflow-connection.js";
import { nodeTransport } from "./node-transport.js";
import {
	ExpungeRefusedError,
	FETCHED_PIECE_BYTES,
	FlagRefusedError,
	type ImapMessage,
	MailConnectionError,
	MailCutOffError,
	MailLeftFolderError,
} from "./types.js";

describe("toIsoDateString", () => {
	it("converts a Date to an ISO string", () => {
		const date = new Date("2026-06-21T10:20:30.000Z");
		assert.strictEqual(toIsoDateString(date), "2026-06-21T10:20:30.000Z");
	});

	it("converts a date string to an ISO string", () => {
		assert.strictEqual(
			toIsoDateString("2026-06-21T10:20:30.000Z"),
			"2026-06-21T10:20:30.000Z",
		);
	});

	it("converts an epoch number to an ISO string", () => {
		assert.strictEqual(toIsoDateString(0), new Date(0).toISOString());
	});

	it('returns "" for an invalid date string', () => {
		assert.strictEqual(toIsoDateString("not a date"), "");
	});

	it('returns "" for an invalid Date', () => {
		assert.strictEqual(toIsoDateString(new Date("not a date")), "");
	});

	it('returns "" for undefined', () => {
		assert.strictEqual(toIsoDateString(undefined), "");
	});

	it('returns "" for null', () => {
		assert.strictEqual(toIsoDateString(null), "");
	});

	it('returns "" for a non-Date value without toISOString instead of throwing', () => {
		assert.strictEqual(toIsoDateString({ foo: "bar" }), "");
	});
});

describe("toInternalDate", () => {
	it("passes through a valid Date", () => {
		const date = new Date("2026-06-21T10:20:30.000Z");
		assert.strictEqual(toInternalDate(date), date);
	});

	it("parses a valid date string", () => {
		const result = toInternalDate("2026-06-21T10:20:30.000Z");
		assert.ok(result instanceof Date);
		assert.strictEqual(result?.toISOString(), "2026-06-21T10:20:30.000Z");
	});

	it("parses a numeric epoch", () => {
		const result = toInternalDate(0);
		assert.strictEqual(result?.getTime(), 0);
	});

	it("returns null for an absent value (transient imapflow row, #408)", () => {
		assert.strictEqual(toInternalDate(null), null);
		assert.strictEqual(toInternalDate(undefined), null);
	});

	it("falls back to a valid now for an unparseable string, never NaN", () => {
		const result = toInternalDate("not a date");
		assert.ok(result instanceof Date);
		assert.ok(Number.isFinite(result?.getTime()));
	});

	it("falls back to a valid now for an Invalid Date object", () => {
		const result = toInternalDate(new Date("nonsense"));
		assert.ok(result instanceof Date);
		assert.ok(Number.isFinite(result?.getTime()));
	});

	it("falls back to a valid now for an unexpected type instead of throwing", () => {
		const result = toInternalDate({ foo: "bar" });
		assert.ok(result instanceof Date);
		assert.ok(Number.isFinite(result?.getTime()));
	});
});

const buildConnectionWithClient = (client: unknown): ImapFlowConnection => {
	const connection = new ImapFlowConnection({
		host: "localhost",
		port: 143,
		user: "alice@example.com",
		credentials: { kind: "password", password: "x" },
		tls: false,
		startTls: false,
		transport: nodeTransport(),
	});
	Object.assign(connection as unknown as Record<string, unknown>, {
		client,
		_state: "authenticated",
	});
	return connection;
};

const fakeMailbox = (path: string, exists: number) => ({
	path,
	delimiter: "/",
	flags: new Set<string>(),
	permanentFlags: new Set<string>(),
	uidValidity: 1n,
	uidNext: exists + 1,
	exists,
	readOnly: true,
});

describe("convertSearchCriteria — a criterion never silently widens to ALL (#912)", () => {
	it("compiles a Message-ID header criterion into a header query", () => {
		assert.deepStrictEqual(
			convertSearchCriteria([["HEADER", "Message-ID", "<abc@example.com>"]]),
			{ header: { "message-id": "<abc@example.com>" } },
		);
	});

	it("carries a Message-ID holding a quote and a CRLF as a value, not as syntax", () => {
		const hostile = '<a"b@example.com>\r\nUID 1';

		assert.deepStrictEqual(
			convertSearchCriteria([["HEADER", "Message-ID", hostile]]),
			{ header: { "message-id": hostile } },
		);
	});

	it("keeps a __proto__ header name as an own query term instead of losing it to the prototype setter", () => {
		const query = convertSearchCriteria([["HEADER", "__proto__", "x"]]);
		const header = query.header;

		assert.ok(typeof header === "object" && header !== null);
		assert.deepStrictEqual(Object.getOwnPropertyNames(header), ["__proto__"]);
		assert.strictEqual(
			Object.getOwnPropertyDescriptor(header, "__proto__")?.value,
			"x",
		);
		assert.notDeepStrictEqual(query, {});
	});

	it("throws on an empty criteria list rather than compiling to {}", () => {
		assert.throws(
			() => convertSearchCriteria([]),
			/Empty IMAP search criteria list/,
		);
	});

	it("merges several header criteria into one header query", () => {
		assert.deepStrictEqual(
			convertSearchCriteria([
				["HEADER", "Message-ID", "<a@example.com>"],
				["HEADER", "X-Remit-Trace", "abc"],
			]),
			{ header: { "message-id": "<a@example.com>", "x-remit-trace": "abc" } },
		);
	});

	it("still compiles the flag and value criteria every caller uses", () => {
		assert.deepStrictEqual(convertSearchCriteria(["ALL"]), {});
		assert.deepStrictEqual(convertSearchCriteria(["DELETED"]), {
			deleted: true,
		});
		assert.deepStrictEqual(convertSearchCriteria([["UID", "42"]]), {
			uid: "42",
		});
		assert.deepStrictEqual(convertSearchCriteria([["SEQ", "1:50"]]), {
			seq: "1:50",
		});
	});

	it("throws on an unrecognised string criterion instead of compiling to {}", () => {
		assert.throws(
			() => convertSearchCriteria(['HEADER Message-ID "<abc@example.com>"']),
			/Unsupported IMAP search criterion/,
		);
	});

	it("throws on an unrecognised keyed criterion", () => {
		assert.throws(
			() => convertSearchCriteria([["BODY", "invoice"]]),
			/Unsupported IMAP search criterion/,
		);
	});

	it("throws on a keyed criterion carrying the wrong number of values", () => {
		assert.throws(
			() => convertSearchCriteria([["UID"]]),
			/Unsupported IMAP search criterion/,
		);
		assert.throws(
			() => convertSearchCriteria([["HEADER", "Message-ID"]]),
			/Unsupported IMAP search criterion/,
		);
	});

	it("throws on a criterion that is neither a string nor an array", () => {
		assert.throws(
			() => convertSearchCriteria([{ header: "Message-ID" }]),
			/Unsupported IMAP search criterion/,
		);
	});
});

describe("ImapFlowConnection.search — the probe every stale-row reconcile rests on (#102)", () => {
	const buildSearchConnection = (
		result: unknown,
		calls: Array<{ query: unknown; options: unknown }> = [],
	): ImapFlowConnection => {
		const connection = buildConnectionWithClient({
			mailboxOpen: async (path: string) => fakeMailbox(path, 1),
			search: async (query: unknown, options: unknown) => {
				calls.push({ query, options });
				return result;
			},
		});
		return connection;
	};

	it("translates a UID criterion into a UID SEARCH answering UIDs, not sequence numbers", async () => {
		const calls: Array<{ query: unknown; options: unknown }> = [];
		const connection = buildSearchConnection([42], calls);
		await connection.openBox("INBOX", true);

		const result = await connection.search([["UID", "42"]]);

		assert.deepStrictEqual(result, [42]);
		assert.deepStrictEqual(calls, [
			{ query: { uid: "42" }, options: { uid: true } },
		]);
	});

	it("hands imapflow a header query for a Message-ID probe, not an empty object", async () => {
		const calls: Array<{ query: unknown; options: unknown }> = [];
		const connection = buildSearchConnection([], calls);
		await connection.openBox("Archive", true);

		await connection.search([["HEADER", "Message-ID", "<abc@example.com>"]]);

		assert.deepStrictEqual(calls, [
			{
				query: { header: { "message-id": "<abc@example.com>" } },
				options: { uid: true },
			},
		]);
	});

	it("answers an empty array when the server matched nothing", async () => {
		const connection = buildSearchConnection([]);
		await connection.openBox("INBOX", true);

		assert.deepStrictEqual(await connection.search([["UID", "42"]]), []);
	});

	it("throws on a failed SEARCH instead of reporting it as no matches", async () => {
		const connection = buildSearchConnection(false);
		await connection.openBox("INBOX", true);

		await assert.rejects(
			() => connection.search([["UID", "42"]]),
			/SEARCH failed/,
		);
	});
});

describe("ImapFlowConnection.getMailboxStatus — deletedCount (#1042)", () => {
	it("returns the SEARCH \\Deleted count alongside the STATUS counts", async () => {
		const searchQueries: Array<Record<string, unknown>> = [];
		const connection = buildConnectionWithClient({
			status: async () => ({
				path: "INBOX",
				messages: 10,
				recent: 0,
				unseen: 3,
				uidNext: 11,
				uidValidity: 1n,
				highestModseq: 0n,
			}),
			mailboxOpen: async (path: string) => fakeMailbox(path, 10),
			search: async (query: Record<string, unknown>) => {
				searchQueries.push(query);
				return query.deleted ? [1, 2] : [];
			},
		});

		const status = await connection.getMailboxStatus("INBOX");

		assert.strictEqual(status.messages, 10);
		assert.strictEqual(status.unseen, 3);
		assert.strictEqual(status.deletedCount, 2);
		assert.deepStrictEqual(searchQueries, [{ deleted: true }]);
	});

	it("reports zero deleted when SEARCH \\Deleted has no matches", async () => {
		const connection = buildConnectionWithClient({
			status: async () => ({
				path: "INBOX",
				messages: 4,
				recent: 0,
				unseen: 0,
				uidNext: 5,
				uidValidity: 1n,
				highestModseq: 0n,
			}),
			mailboxOpen: async (path: string) => fakeMailbox(path, 4),
			search: async () => [],
		});

		const status = await connection.getMailboxStatus("INBOX");

		assert.strictEqual(status.deletedCount, 0);
	});

	it("carries highestModseq above 2^53 as a lossless decimal string (reader#9)", async () => {
		const modseq = 18446744073709551615n;
		const connection = buildConnectionWithClient({
			status: async () => ({
				path: "INBOX",
				messages: 1,
				recent: 0,
				unseen: 0,
				uidNext: 2,
				uidValidity: 1n,
				highestModseq: modseq,
			}),
			mailboxOpen: async (path: string) => fakeMailbox(path, 1),
			search: async () => [],
		});

		const status = await connection.getMailboxStatus("INBOX");

		assert.strictEqual(status.highestModseq, "18446744073709551615");
		assert.strictEqual(BigInt(status.highestModseq), modseq);
	});
});

describe("ImapFlowConnection CONDSTORE (reader#20)", () => {
	const buildCondstoreConnection = (options: {
		enabled: Set<string>;
		noModseq?: boolean;
		fetched?: Array<Record<string, unknown>>;
		record?: Array<{ range: string; options: Record<string, unknown> }>;
	}): ImapFlowConnection => {
		const connection = buildConnectionWithClient({
			enabled: options.enabled,
			mailbox: { ...fakeMailbox("INBOX", 1), noModseq: options.noModseq },
			mailboxOpen: async (path: string) => fakeMailbox(path, 1),
			fetch: (
				range: string,
				_query: Record<string, unknown>,
				fetchOptions: Record<string, unknown>,
			) => {
				options.record?.push({ range, options: fetchOptions });
				return (async function* () {
					for (const row of options.fetched ?? []) yield row;
				})();
			},
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "INBOX",
		});
		return connection;
	};

	it("reports CONDSTORE only when the session enabled it and the mailbox keeps mod-sequences", () => {
		assert.strictEqual(
			buildCondstoreConnection({
				enabled: new Set(["CONDSTORE"]),
			}).supportsCondstore(),
			true,
		);
		assert.strictEqual(
			buildCondstoreConnection({ enabled: new Set() }).supportsCondstore(),
			false,
		);
		assert.strictEqual(
			buildCondstoreConnection({
				enabled: new Set(["CONDSTORE"]),
				noModseq: true,
			}).supportsCondstore(),
			false,
		);
	});

	it("refuses CHANGEDSINCE without CONDSTORE rather than fetching the whole mailbox", async () => {
		const connection = buildCondstoreConnection({ enabled: new Set() });

		await assert.rejects(() => connection.fetchChangedSince(500n), /CONDSTORE/);
	});

	it("passes the mod-sequence through as a BigInt over the whole UID space", async () => {
		const record: Array<{ range: string; options: Record<string, unknown> }> =
			[];
		const connection = buildCondstoreConnection({
			enabled: new Set(["CONDSTORE"]),
			record,
			fetched: [
				{
					uid: 7,
					seq: 7,
					flags: new Set(["\\Seen"]),
					internalDate: new Date(0),
					size: 10,
					modseq: 18446744073709551615n,
				},
			],
		});

		const { changes } = await connection.fetchChangedSince(500n);

		assert.deepStrictEqual(record, [
			{ range: "1:*", options: { uid: true, changedSince: 500n } },
		]);
		assert.deepStrictEqual(changes, [
			{ uid: 7, modseq: "18446744073709551615" },
		]);
	});
});

describe("ImapFlowConnection flags", () => {
	it("leaves out a row without flags, which is no mail without marks", async () => {
		const connection = buildConnectionWithClient({
			fetch: () =>
				(async function* () {
					yield { uid: 1, flags: new Set(["\\Seen"]) };
					yield { uid: 2 };
					yield { uid: 3, flags: new Set() };
				})(),
		});
		Object.assign(connection, { currentMailbox: "INBOX" });

		assert.deepEqual(await connection.fetchFlags([1, 2, 3]), [
			{ uid: 1, flags: ["\\Seen"] },
			{ uid: 3, flags: [] },
		]);
	});
});

describe("ImapFlowConnection message envelopes (issue #72)", () => {
	const fetchRows = async (
		rows: Array<Record<string, unknown>>,
	): Promise<ImapMessage[]> => {
		const connection = buildConnectionWithClient({
			enabled: new Set(),
			mailbox: fakeMailbox("INBOX", 1),
			mailboxOpen: async (path: string) => fakeMailbox(path, 1),
			fetch: () =>
				(async function* () {
					for (const row of rows) yield row;
				})(),
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "INBOX",
		});
		return connection.fetchMessages([1]);
	};

	it("leaves an absent ENVELOPE absent instead of synthesising an empty one", async () => {
		// A synthesised envelope made every `if (!msg.envelope)` guard downstream
		// unreachable, so the row was saved as a message with no sender, subject
		// or date under a `generated:` key — indistinguishable from real mail.
		const [message] = await fetchRows([
			{ uid: 1, seq: 1, internalDate: new Date(0), size: 10 },
		]);
		assert.equal(message?.envelope, undefined);
	});

	it("still converts an envelope the server did send", async () => {
		const [message] = await fetchRows([
			{
				uid: 1,
				seq: 1,
				internalDate: new Date(0),
				size: 10,
				envelope: {
					subject: "Hello",
					messageId: "<a@example.com>",
					from: [{ address: "sender@example.com" }],
				},
			},
		]);
		assert.equal(message?.envelope?.subject, "Hello");
		assert.equal(message?.envelope?.from[0]?.mailbox, "sender");
	});

	it("reads the thread and the mailing list from the headers of a listing", async () => {
		const [message] = await fetchRows([
			{
				uid: 1,
				seq: 1,
				internalDate: new Date(0),
				headers: Buffer.from(
					"References: <a@example.com>\r\n <b@example.com>\r\nList-Id: Weekly news\r\n <Weekly.example.com>\r\n\r\n",
				),
			},
		]);
		assert.deepEqual(message?.references, [
			"<a@example.com>",
			"<b@example.com>",
		]);
		assert.equal(message?.listId, "weekly.example.com");
	});
});

describe("ImapFlowConnection.fetchMessageBodies — a body the server no longer has", () => {
	const fetchBodies = async (
		rows: Array<Record<string, unknown>>,
	): Promise<number[]> => {
		const connection = buildConnectionWithClient({
			mailbox: fakeMailbox("INBOX", 1),
			mailboxOpen: async (path: string) => fakeMailbox(path, 1),
			fetch: () =>
				(async function* () {
					for (const row of rows) yield row;
				})(),
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "INBOX",
		});
		const uids: number[] = [];
		for await (const { uid } of connection.fetchMessageBodies([1, 2])) {
			uids.push(uid);
		}
		return uids;
	};

	it("leaves out a row whose source is false instead of failing the batch", async () => {
		assert.deepStrictEqual(
			await fetchBodies([
				{ uid: 1, source: false },
				{ uid: 2, source: Buffer.from("Subject: x\r\n\r\nhi") },
			]),
			[2],
		);
	});
});

describe("ImapFlowConnection.openMessageBody", () => {
	const PIECE = Buffer.alloc(FETCHED_PIECE_BYTES, "a");

	const opened = async (options: {
		pieces: () => AsyncGenerator<Buffer>;
		size: number;
	}) => {
		const client = {
			usable: true,
			mailbox: fakeMailbox("INBOX", 1) as unknown,
			download: async () => ({
				meta: { expectedSize: options.size },
				content,
			}),
		};
		const content = Readable.from(options.pieces(), { objectMode: false });
		const connection = buildConnectionWithClient(client);
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "INBOX",
		});
		const mail = await connection.openMessageBody(1);
		assert.ok(mail);
		return { client, content, mail };
	};

	it("gives a mail that ends at the end of a piece whole", async () => {
		const { mail } = await opened({
			size: 2 * PIECE.length,
			pieces: async function* () {
				yield PIECE;
				yield PIECE;
			},
		});
		assert.equal((await buffer(mail)).length, 2 * PIECE.length);
	});

	it("fails when the server sends no more of a mail it no longer has", async () => {
		const { mail } = await opened({
			size: 2 * PIECE.length + 1,
			pieces: async function* () {
				yield PIECE;
			},
		});
		await assert.rejects(buffer(mail), MailCutOffError);
	});

	it("fails when imapflow finds the mail gone", async () => {
		const { mail } = await opened({
			size: 2 * PIECE.length,
			pieces: async function* () {
				yield PIECE;
				throw Object.assign(new Error("Message disappeared"), {
					code: "DownloadIncomplete",
				});
			},
		});
		await assert.rejects(buffer(mail), MailCutOffError);
	});

	it("takes nothing more once the folder is opened again", async () => {
		const { client, mail } = await opened({
			size: 2 * PIECE.length,
			pieces: async function* () {
				yield PIECE;
				client.mailbox = fakeMailbox("INBOX", 1);
				yield PIECE;
			},
		});
		await assert.rejects(buffer(mail), MailCutOffError);
	});

	it("names a lost connection as one", async () => {
		const { client, mail } = await opened({
			size: 2 * PIECE.length,
			pieces: async function* () {
				yield PIECE;
				Object.assign(client, { usable: false, mailbox: false });
				yield PIECE;
			},
		});
		await assert.rejects(
			buffer(mail),
			(error: unknown) =>
				error instanceof MailConnectionError && error.kind === "network",
		);
	});

	it("stops the download of a mail that is closed unread", async () => {
		const { content, mail } = await opened({
			size: PIECE.length,
			pieces: async function* () {
				yield PIECE;
			},
		});
		const closed = once(content, "close", {
			signal: AbortSignal.timeout(2_000),
		});
		mail.destroy();
		await closed;
	});
});

describe("ImapFlowConnection.getMailboxStatus", () => {
	it("throws when STATUS gives no result instead of reporting an empty mailbox", async () => {
		let searched = false;
		const connection = buildConnectionWithClient({
			usable: true,
			status: async () => false,
			search: async () => {
				searched = true;
				return [];
			},
		});

		await assert.rejects(
			connection.getMailboxStatus("Shared/Team"),
			/STATUS returned no result for Shared\/Team/,
		);
		assert.equal(searched, false);
	});

	it("reports a refusal only while the connection is still usable", async () => {
		const refused = buildConnectionWithClient({
			usable: true,
			status: async () => false,
		});
		assert.deepEqual(await refused.readMailboxStatus("Shared/Team"), {
			outcome: "Refused",
		});

		const dropped = buildConnectionWithClient({
			usable: false,
			status: async () => false,
		});
		await assert.rejects(
			dropped.readMailboxStatus("Shared/Team"),
			(error: unknown) =>
				error instanceof MailConnectionError && error.kind === "network",
		);
	});
});

describe("ImapFlowConnection.readListedStatuses", () => {
	const status = {
		messages: 3,
		recent: 0,
		unseen: 1,
		uidNext: 9,
		uidValidity: 7n,
		highestModseq: 12n,
	};
	const without = (key: keyof typeof status) => ({
		...status,
		[key]: undefined,
	});
	const listing = (capabilities: string[], listed: unknown[]) =>
		buildConnectionWithClient({
			usable: true,
			capabilities: new Map(capabilities.map((name) => [name, true])),
			mailbox: false,
			mailboxOpen: async (path: string) => fakeMailbox(path, 3),
			list: async () => listed,
		});

	it("gives only complete answers, and none for the open folder", async () => {
		const connection = listing(
			["LIST-STATUS", "CONDSTORE"],
			[
				{ path: "INBOX", status },
				{ path: "Open", status },
				{ path: "Refused" },
				{ path: "Failed", status: false },
				{ path: "No count", status: without("messages") },
				{ path: "No unread", status: without("unseen") },
				{ path: "No next UID", status: without("uidNext") },
				{ path: "No UIDVALIDITY", status: without("uidValidity") },
				{ path: "No counter", status: without("highestModseq") },
			],
		);
		await connection.openBox("Open");

		assert.deepEqual(
			[...(await connection.readListedStatuses())],
			[["INBOX", { ...status, uidValidity: 7, highestModseq: "12" }]],
		);
	});

	it("takes an answer without a change counter from a server that has none", async () => {
		const connection = listing(
			["LIST-STATUS"],
			[{ path: "INBOX", status: without("highestModseq") }],
		);

		const statuses = await connection.readListedStatuses();

		assert.equal(statuses.get("INBOX")?.highestModseq, "0");
	});

	it("asks nothing of a server without LIST-STATUS", async () => {
		const connection = listing(["CONDSTORE"], [{ path: "INBOX", status }]);

		assert.equal((await connection.readListedStatuses()).size, 0);
	});
});

describe("ImapFlowConnection.readFolderIdentity", () => {
	const answers = [
		{
			reply: "both values",
			status: { path: "Old", messages: 0, uidValidity: 7n },
			read: { outcome: "Read", uidValidity: 7, messages: 0 },
		},
		{
			reply: "no UIDVALIDITY",
			status: { path: "Old", messages: 0 },
			read: { outcome: "Incomplete" },
		},
		{
			reply: "no message count",
			status: { path: "Old", uidValidity: 7n },
			read: { outcome: "Incomplete" },
		},
	];
	for (const { reply, status, read } of answers) {
		it(`reads a STATUS reply with ${reply} as ${read.outcome}`, async () => {
			const connection = buildConnectionWithClient({
				usable: true,
				status: async () => status,
			});

			assert.deepEqual(await connection.readFolderIdentity("Old"), read);
		});
	}
});

describe("ImapFlowConnection.openBox on a connection reused across operations", () => {
	const recordingClient = () => {
		const opens: Array<{ path: string; readOnly: boolean }> = [];
		const client: {
			mailbox: ReturnType<typeof fakeMailbox> | false;
			mailboxOpen: (
				path: string,
				options: { readOnly: boolean },
			) => Promise<ReturnType<typeof fakeMailbox>>;
		} = {
			mailbox: false,
			mailboxOpen: async (path, { readOnly }) => {
				opens.push({ path, readOnly });
				client.mailbox = { ...fakeMailbox(path, 1), readOnly };
				return client.mailbox;
			},
		};
		return { client, opens };
	};

	it("selects read-write a mailbox it last examined read-only", async () => {
		const { client, opens } = recordingClient();
		const connection = buildConnectionWithClient(client);

		await connection.openBox("INBOX", true);
		const status = await connection.openBox("INBOX", false);

		assert.deepStrictEqual(opens, [
			{ path: "INBOX", readOnly: true },
			{ path: "INBOX", readOnly: false },
		]);
		assert.strictEqual(status.readOnly, false);
	});

	it("reuses a read-write selection for a later read-only open", async () => {
		const { client, opens } = recordingClient();
		const connection = buildConnectionWithClient(client);

		await connection.openBox("INBOX", false);
		await connection.openBox("INBOX", true);

		assert.deepStrictEqual(opens, [{ path: "INBOX", readOnly: false }]);
	});

	// Dovecot keeps finding a moved message in a session that had the folder
	// open already.
	it("selects an open mailbox again when asked what it holds now", async () => {
		const { client, opens } = recordingClient();
		const connection = buildConnectionWithClient(client);

		await connection.openBox("INBOX", false);
		await connection.openBox("INBOX", false, true);

		assert.strictEqual(opens.length, 2);
	});
});

describe("ImapFlowConnection.deleteMessages", () => {
	const done = { next: () => {}, response: { command: "OK" } };

	/** `holds` answers each SEARCH in turn. */
	const deleting = (...holds: Array<number[] | false>) => {
		const erased: string[] = [];
		const connection = buildConnectionWithClient({
			capabilities: new Map([["UIDPLUS", true]]),
			exec: async () => done,
			search: async () => holds.shift(),
			messageDelete: async (range: string) => {
				erased.push(range);
			},
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "Trash",
		});
		return { connection, erased };
	};

	it("answers the mail that the mailbox still held, and which of it was not marked", async () => {
		const { connection, erased } = deleting([7, 8], [8], []);

		assert.deepEqual(await connection.deleteMessages([5, 7, 8]), {
			erased: [7, 8],
			unmarked: [8],
		});
		assert.deepEqual(erased, ["5,7,8"]);
		assert.deepEqual(await deleting([]).connection.deleteMessages([5]), {
			erased: [],
			unmarked: [],
		});
	});

	it("takes an erase as done only when the server no longer holds the mail", async () => {
		const refused = deleting([5], [5], [5]).connection;
		await assert.rejects(refused.deleteMessages([5]), ExpungeRefusedError);

		const unknown = deleting([5], [5], false).connection;
		await assert.rejects(unknown.deleteMessages([5]), /SEARCH failed/);
	});

	it("does not take mail as erased that another program took since the folder was opened", async () => {
		let known = [5];
		const connection = buildConnectionWithClient({
			exec: async () => {
				known = [];
				return done;
			},
			search: async () => known,
			messageDelete: async () => {
				known = [];
			},
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "Trash",
		});

		assert.deepEqual(await connection.deleteMessages([5]), {
			erased: [],
			unmarked: [],
		});
	});
});

describe("ImapFlowConnection.changeFlag", () => {
	/**
	 * imapflow answers a STORE with `answer`, a fetch of the mail after it with
	 * `flags`, or without the mail, and then a search for the mail with `matched`.
	 */
	const changing = (
		answer: boolean,
		matched: number[] | false,
		flags?: string[],
	) => {
		const connection = buildConnectionWithClient({
			messageFlagsAdd: async () => answer,
			messageFlagsRemove: async () => answer,
			search: async () => matched,
			fetchOne: async () => flags && { uid: 5, seq: 1, flags: new Set(flags) },
		});
		Object.assign(connection as unknown as Record<string, unknown>, {
			currentMailbox: "INBOX",
		});
		return connection;
	};

	const changes = [
		{ flagName: "\\Seen", operation: "add", wanted: ["\\Seen"], before: [] },
		{ flagName: "\\Seen", operation: "remove", wanted: [], before: ["\\Seen"] },
		{
			flagName: "\\Flagged",
			operation: "add",
			wanted: ["\\Flagged"],
			before: [],
		},
		{
			flagName: "\\Flagged",
			operation: "remove",
			wanted: [],
			before: ["\\Flagged"],
		},
	] as const;

	for (const { flagName, operation, wanted, before } of changes) {
		it(`takes a change as done only when the mail shows it: ${operation} ${flagName}`, async () => {
			for (const answer of [true, false]) {
				const change = (matched: number[], flags?: readonly string[]) =>
					changing(answer, matched, flags && [...flags]).changeFlag(
						5,
						flagName,
						operation,
					);
				await change([5], wanted);
				await assert.rejects(change([5], before), FlagRefusedError);
				await assert.rejects(change([]), MailLeftFolderError);
			}
		});
	}

	it("believes the flags of the mail, not the answer to the change", async () => {
		const change = (flags: string[]) =>
			changing(true, [5], flags).changeFlag(5, "\\Seen", "add");
		await change(["\\Seen"]);
		await assert.rejects(change([]), FlagRefusedError);
	});

	it("fails without a verdict when the server gives no flags of a mail it has", async () => {
		await assert.rejects(
			changing(true, [5]).changeFlag(5, "\\Seen", "add"),
			/No flags for uid 5/,
		);
	});

	it("fails without a verdict when the connection broke", async () => {
		await assert.rejects(
			changing(false, false).changeFlag(5, "\\Seen", "add"),
			/SEARCH failed/,
		);
	});

	it("accepts a server that keeps no keywords", async () => {
		await changing(false, [5]).changeFlag(5, "$Junk", "add");
	});
});
