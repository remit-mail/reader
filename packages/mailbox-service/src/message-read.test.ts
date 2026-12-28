import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveBodyPartId } from "@remit/data-ports/id";
import { renderablePart } from "@remit/data-ports/message-parts";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	buildBodyPartKey,
	MATERIALIZED_SENTINEL_PART_PATH,
	MATERIALIZED_SENTINEL_V4_PART_PATH,
	type StorageService,
} from "@remit/storage-service";
import { BodySyncService } from "./body-sync.js";
import { BodySyncQueueService } from "./body-sync-queue.js";
import {
	readPartsAtHand,
	readStoredParts,
	resolveBodyReadMiss,
} from "./message-read.js";
import { SyncWarningService } from "./sync-warning.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
} from "./test-helpers/test-store.js";
import type { ImapBodyStructure } from "./types.js";

const ACCOUNT_ID = "account-of-the-reader";

let store: Store;
let storage: StorageService;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let bodySync: BodySyncService;

beforeEach(async () => {
	store = await openStore();
	storage = store.storage();
	imap = new FakeImapServer();
	account = await seedAccount(store, { accountId: ACCOUNT_ID });
	inbox = await seedMailbox(store, account, "INBOX");
	imap.addFolder("INBOX");
	bodySync = new BodySyncService(
		store.message,
		storage,
		store.threadMessage,
		store.address,
		store.mailboxSpecialUse,
		store.envelope,
		new SyncWarningService(store.syncWarning),
		spamConfigFor(store),
		Number.POSITIVE_INFINITY,
		silentLog,
	);
});

afterEach(() => store.close());

/** A message whose raw body is stored and whose parts are still deferred. */
const deferredBody = async (
	raw: Buffer,
	bodyStructure?: ImapBodyStructure,
): Promise<string> => {
	const messageId = await arriveAt(
		store,
		imap,
		account,
		inbox,
		raw,
		bodyStructure,
	);
	await bodySync.syncBodies(
		[messageId],
		account.accountId,
		account.accountConfigId,
		{
			mailboxId: inbox.mailboxId,
			fullPath: inbox.fullPath,
			placement: "inbox",
			uidValidity: inbox.uidValidity,
			createdAt: inbox.createdAt,
		},
		async () => imap.connection(),
		{
			force: false,
			concurrency: 1,
			bytesInFlight: 1024 * 1024,
			isLastAttempt: true,
		},
	);
	return messageId;
};

const syncedBody = async (): Promise<{
	messageId: string;
	partPath: string;
}> => {
	const messageId = await deferredBody(eml({ Subject: "read miss" }));
	const { bodyStorageKey } = await store.message.get(messageId);
	assert.ok(bodyStorageKey);
	await bodySync.ensureBodyPartsStored(
		account.accountConfigId,
		account.accountId,
		messageId,
		bodyStorageKey,
	);
	const leaf = (await store.envelope.listBodyParts(messageId)).find(
		(part) => !part.isMultipart,
	);
	assert.ok(leaf);
	return { messageId, partPath: leaf.partPath };
};

const deps = () => ({
	message: store.message,
	mailbox: store.mailbox,
	envelope: store.envelope,
	storage,
});

const miss = (messageId: string, partPath: string) =>
	resolveBodyReadMiss(deps(), {
		accountConfigId: account.accountConfigId,
		accountId: account.accountId,
		messageId,
		partPath,
	});

const partExists = (messageId: string, partPath: string) =>
	storage.bodyPartExists(
		account.accountConfigId,
		account.accountId,
		messageId,
		partPath,
	);

const deletePart = (messageId: string, partPath: string) =>
	storage.deleteKeys([
		buildBodyPartKey(
			account.accountConfigId,
			account.accountId,
			messageId,
			partPath,
		),
	]);

const giveUpOn = (messageId: string) =>
	storage.storeBodyPart({
		accountConfigId: account.accountConfigId,
		accountId: account.accountId,
		messageId,
		partPath: ".sync-failed",
		content: Buffer.from("{}"),
	});

describe("a content read that found no object", () => {
	it("is not found for a message the store does not hold", async () => {
		assert.equal(await miss("no-such-message", "1"), "NotFound");
	});

	it("is not found for a part path that is no leaf of the message", async () => {
		const { messageId } = await syncedBody();
		assert.equal(await miss(messageId, "9.9"), "NotFound");
	});

	it("is not found under an account that does not hold the message", async () => {
		const { messageId, partPath } = await syncedBody();
		const other = await seedAccount(store);
		assert.equal(
			await resolveBodyReadMiss(deps(), {
				accountConfigId: other.accountConfigId,
				accountId: other.accountId,
				messageId,
				partPath,
			}),
			"NotFound",
		);
	});

	it("is broken once the body sync marked the message failed", async () => {
		const { messageId, partPath } = await syncedBody();
		await giveUpOn(messageId);
		assert.equal(await miss(messageId, partPath), "Broken");
	});

	it("drops a sentinel whose part went missing, so the next describe restores it", async () => {
		const { messageId, partPath } = await syncedBody();
		await deletePart(messageId, partPath);

		assert.equal(await miss(messageId, partPath), "Pending");
		assert.equal(
			await partExists(messageId, MATERIALIZED_SENTINEL_PART_PATH),
			false,
		);

		const { bodyStorageKey } = await store.message.get(messageId);
		assert.ok(bodyStorageKey);
		await bodySync.ensureBodyPartsStored(
			account.accountConfigId,
			account.accountId,
			messageId,
			bodyStorageKey,
		);
		assert.equal(await partExists(messageId, partPath), true);
	});

	it("is pending for a message whose body has not landed yet", async () => {
		const messageId = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ Subject: "not yet" }),
		);
		const leaf = (await store.envelope.listBodyParts(messageId)).find(
			(part) => !part.isMultipart,
		);
		assert.ok(leaf);
		assert.equal(await miss(messageId, leaf.partPath), "Pending");
	});
});

describe("the stored parts of a message", () => {
	let queue: RecordingQueue;

	beforeEach(() => {
		queue = recordingQueue();
	});

	const read = async (messageId: string, maxBytes?: number) => {
		const part = renderablePart(await store.envelope.listBodyParts(messageId));
		assert.ok(part);
		return readStoredParts(
			{
				storage,
				bodySync,
				bodySyncQueue: new BodySyncQueueService({ queue }),
			},
			{
				accountConfigId: account.accountConfigId,
				accountId: account.accountId,
				message: await store.message.get(messageId),
				logger: silentLog,
				maxBytes,
			},
			[part.partPath],
		);
	};

	it("are there on the first read, also for two reads at once", async () => {
		const messageId = await deferredBody(eml({}, "hello"));
		const [leaf] = await store.envelope.listBodyParts(messageId);
		assert.equal(await partExists(messageId, leaf.partPath), false);

		for (const parts of await Promise.all([read(messageId), read(messageId)])) {
			assert.equal(parts.state, "Ready");
			assert.match(parts.contents[0].toString(), /^hello/);
		}
	});

	it("are pending, with nothing asked for, when the body has not landed", async () => {
		const messageId = await arriveAt(store, imap, account, inbox, eml({}, "x"));

		assert.deepEqual(await read(messageId), { state: "Pending" });
		assert.deepEqual(queue.sent, []);
	});

	it("are withheld when the stored mail went missing, which is asked for until the worker gave up", async () => {
		const { messageId } = await syncedBody();
		const { bodyStorageKey } = await store.message.get(messageId);
		assert.ok(bodyStorageKey);
		await storage.delete(bodyStorageKey);
		await deletePart(messageId, MATERIALIZED_SENTINEL_PART_PATH);

		assert.deepEqual(await read(messageId), { state: "Pending" });
		assert.equal(queue.sent.length, 1);

		await giveUpOn(messageId);
		assert.deepEqual(await read(messageId), { state: "Broken" });
		assert.equal(queue.sent.length, 1);
	});

	const FILE = 'attachment; filename="notes.txt"';
	const FILE_FIRST = "<text-file-4@example.com>";
	const withTextFile = () =>
		deferredBody(
			eml(
				{
					"Message-ID": FILE_FIRST,
					"Content-Type": 'multipart/mixed; boundary="b"',
				},
				[
					"--b",
					"Content-Type: text/plain",
					"",
					"hello",
					"--b",
					"Content-Type: text/plain",
					`Content-Disposition: ${FILE}`,
					"",
					"in notes.txt",
					"--b--",
				].join("\r\n"),
			),
			{
				type: "multipart/mixed",
				childNodes: [
					{ part: "1", type: "text/plain", size: 5 },
					{
						part: "2",
						type: "text/plain",
						size: 12,
						disposition: "attachment",
						dispositionParameters: { filename: "notes.txt" },
					},
				],
			},
		);
	const storedText = async (messageId: string, partPath: string) =>
		(
			await storage.retrieveBodyPart(
				account.accountConfigId,
				account.accountId,
				messageId,
				partPath,
			)
		)?.toString("utf8");

	const textOf = async (messageId: string) => {
		const stored = await read(messageId);
		return stored.state === "Ready" && stored.contents[0].toString("utf8");
	};

	it("are all there after a read that stopped halfway, which vouches for none", async () => {
		const messageId = await withTextFile();
		const { storeBodyPart } = storage;
		storage.storeBodyPart = async (params) => {
			if (params.partPath === "1") throw new Error("the disk is full");
			return storeBodyPart(params);
		};
		await assert.rejects(read(messageId), /the disk is full/);
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
		assert.equal(
			await partExists(messageId, MATERIALIZED_SENTINEL_V4_PART_PATH),
			false,
		);

		storage.storeBodyPart = storeBodyPart;
		assert.equal(await textOf(messageId), "hello");
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
	});

	it("come from the mail a copy was made of", async () => {
		const original = await withTextFile();
		const { bodyStorageKey } = await store.message.get(original);
		assert.ok(bodyStorageKey);
		const copy = await deferredBody(
			eml({ "Message-ID": "<copy@x.test>" }, "x"),
		);
		await store.message.update(copy, { bodyStorageKey });

		assert.equal(await textOf(copy), "hello");
	});

	it("are the message's own when the index lists the text file first", async () => {
		const messageId = await withTextFile();
		assert.ok(
			deriveBodyPartId(messageId, "2") < deriveBodyPartId(messageId, "1"),
		);

		assert.equal(await textOf(messageId), "hello");
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
	});

	const atHand = async (messageId: string) =>
		readPartsAtHand(
			storage,
			{
				accountConfigId: account.accountConfigId,
				accountId: account.accountId,
				messageId,
				bodyParts: await store.envelope.listBodyParts(messageId),
				maxBytes: 100,
			},
			["1"],
		);

	it("are put right from the stored mail when the parts were stored wrong", async () => {
		const messageId = await withTextFile();
		for (const [partPath, content] of [
			["1", ""],
			["2", "hello"],
			[MATERIALIZED_SENTINEL_PART_PATH, ""],
		]) {
			await storage.storeBodyPart({
				accountConfigId: account.accountConfigId,
				accountId: account.accountId,
				messageId,
				partPath,
				content: Buffer.from(content),
			});
		}

		assert.equal(await atHand(messageId), undefined);
		assert.equal(await textOf(messageId), "hello");
		assert.deepEqual(await atHand(messageId), {
			state: "Ready",
			contents: [Buffer.from("hello")],
		});
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
		assert.equal(
			await partExists(messageId, MATERIALIZED_SENTINEL_V4_PART_PATH),
			true,
		);
	});

	it("are made again beside a text file, which keeps its own content", async () => {
		const messageId = await withTextFile();
		assert.equal(await textOf(messageId), "hello");
		await deletePart(messageId, "1");

		assert.equal(await textOf(messageId), "hello");
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
	});

	it("bring back a text file that went missing, on the read after its miss", async () => {
		const messageId = await withTextFile();
		await read(messageId);
		await deletePart(messageId, "2");

		assert.equal(await miss(messageId, "2"), "Pending");
		await read(messageId);

		assert.equal(await storedText(messageId, "2"), "in notes.txt");
	});

	it("are made again from the stored mail, also when the worker once gave up on it", async () => {
		const { messageId, partPath } = await syncedBody();
		const before = await read(messageId);
		await giveUpOn(messageId);
		await deletePart(messageId, partPath);

		assert.deepEqual(await read(messageId), before);
		assert.equal(before.state, "Ready");
		assert.deepEqual(queue.sent, []);
	});

	it("are given whole, or refused over the size the caller takes", async () => {
		const messageId = await deferredBody(eml({}, "a".repeat(1000)));

		const whole = await read(messageId);

		assert.equal(whole.state, "Ready");
		const [{ byteLength }] = whole.contents;
		assert.deepEqual(await read(messageId, byteLength), whole);
		assert.deepEqual(await read(messageId, byteLength - 1), {
			state: "TooLarge",
		});
		assert.deepEqual(queue.sent, []);
	});
});
