import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveBodyPartId } from "@remit/data-ports/id";
import {
	buildBodyPartKey,
	MATERIALIZED_SENTINEL_PART_PATH,
	MATERIALIZED_SENTINEL_V3_PART_PATH,
	type StorageService,
} from "@remit/storage-service";
import { BodySyncService } from "./body-sync.js";
import {
	MAX_DESCRIBED_BODY_BYTES,
	materializeBodyParts,
	readMessageBody,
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
		{ force: false, concurrency: 1, bytesInFlight: 1024 * 1024 },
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
		await storage.storeBodyPart({
			accountConfigId: account.accountConfigId,
			accountId: account.accountId,
			messageId,
			partPath: ".sync-failed",
			content: Buffer.from("{}"),
		});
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

describe("the text a description carries", () => {
	const describeBody = async (messageId: string) => {
		const cued: unknown[] = [];
		const message = await store.message.get(messageId);
		const ids = {
			accountConfigId: account.accountConfigId,
			accountId: account.accountId,
			messageId,
		};
		const { ready } = await materializeBodyParts(bodySync, {
			...ids,
			mailboxId: message.mailboxId,
			uid: message.uid,
			bodyStorageKey: message.bodyStorageKey,
			cue: {
				requestBodySync: async (input) => {
					cued.push(input);
				},
			},
			logger: silentLog,
		});
		const parts = await store.envelope.listBodyParts(messageId);
		return {
			body: await readMessageBody(storage, { ...ids, ready }, parts),
			cued,
		};
	};

	const html = (text: string) =>
		eml({ "Content-Type": "text/html; charset=utf-8" }, text);

	it("is there on the first open, also for two descriptions at once", async () => {
		const messageId = await deferredBody(html("<p>h\u00e9 \u{1F600}</p>"));
		const [leaf] = await store.envelope.listBodyParts(messageId);
		assert.equal(await partExists(messageId, leaf.partPath), false);

		const both = await Promise.all([
			describeBody(messageId),
			describeBody(messageId),
		]);

		for (const { body } of both) {
			assert.equal(body?.state, "Ready");
			assert.match(body.content, /<p>h\u00e9 \u{1F600}<\/p>/u);
		}
	});

	it("is pending, with nothing asked for, when the body has not landed", async () => {
		const messageId = await arriveAt(store, imap, account, inbox, html("x"));

		const { body, cued } = await describeBody(messageId);

		assert.equal(body?.state, "Pending");
		assert.deepEqual(cued, []);
	});

	it("is withheld when the stored body went missing, though its part is there", async () => {
		const { messageId, partPath } = await syncedBody();
		const { bodyStorageKey } = await store.message.get(messageId);
		assert.ok(bodyStorageKey);
		await storage.delete(bodyStorageKey);
		await deletePart(messageId, MATERIALIZED_SENTINEL_PART_PATH);

		const { body, cued } = await describeBody(messageId);

		assert.deepEqual(body, { state: "Pending", partPath });
		assert.equal(cued.length, 1);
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

	it("is the message's own when the index lists the text file first", async () => {
		const messageId = await withTextFile();
		assert.ok(
			deriveBodyPartId(messageId, "2") < deriveBodyPartId(messageId, "1"),
		);

		assert.deepEqual((await describeBody(messageId)).body, {
			state: "Ready",
			partPath: "1",
			content: "hello",
		});
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
	});

	it("is put right from the stored mail when the parts were stored wrong", async () => {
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

		const { body } = await describeBody(messageId);

		assert.equal(body?.state === "Ready" && body.content, "hello");
		assert.equal(await storedText(messageId, "2"), "in notes.txt");
		assert.equal(
			await partExists(messageId, MATERIALIZED_SENTINEL_V3_PART_PATH),
			true,
		);
	});

	it("is none for a mail with only an attachment", async () => {
		const messageId = await deferredBody(
			eml({
				"Content-Type": "application/pdf",
				"Content-Disposition": 'attachment; filename="a.pdf"',
			}),
		);

		assert.deepEqual((await describeBody(messageId)).body, { state: "None" });
	});

	it("is left out when the stored text is over the limit", async () => {
		const messageId = await deferredBody(
			html("a".repeat(MAX_DESCRIBED_BODY_BYTES + 1)),
		);

		assert.equal((await describeBody(messageId)).body, undefined);
	});
});
