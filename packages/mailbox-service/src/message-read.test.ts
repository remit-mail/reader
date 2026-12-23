import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import {
	buildBodyPartKey,
	MATERIALIZED_SENTINEL_PART_PATH,
	type StorageService,
} from "@remit/storage-service";
import { BodySyncService } from "./body-sync.js";
import {
	MAX_DESCRIBED_BODY_BYTES,
	materializeBodyParts,
	readMessageBody,
	readMessageText,
	resolveBodyReadMiss,
} from "./message-read.js";
import { SyncWarningService } from "./sync-warning.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	messageAtUid,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
	syncFolder,
} from "./test-helpers/test-store.js";
import type { ImapBodyStructure } from "./types.js";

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
	account = await seedAccount(store);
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
	const uid = imap.deliver("INBOX", raw, { bodyStructure });
	await syncFolder(store, account, inbox, imap);
	const { messageId } = await messageAtUid(store, inbox, uid);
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

	it("is none for a mail with only an attachment", async () => {
		const messageId = await deferredBody(
			eml({
				"Content-Type": "application/pdf",
				"Content-Disposition": 'attachment; filename="a.pdf"',
			}),
		);

		assert.deepEqual((await describeBody(messageId)).body, { state: "None" });
	});

	it("is left out when the pictures inside it make it too large", async () => {
		const picture = Buffer.alloc(MAX_DESCRIBED_BODY_BYTES, 1);
		const messageId = await deferredBody(
			eml(
				{ "Content-Type": 'multipart/related; boundary="b"' },
				[
					"--b",
					"Content-Type: text/html",
					"",
					'<img src="cid:one">',
					"--b",
					"Content-Type: image/png",
					"Content-ID: <one>",
					"Content-Disposition: inline",
					"Content-Transfer-Encoding: base64",
					"",
					picture.toString("base64").replace(/.{76}/g, "$&\r\n"),
					"--b--",
				].join("\r\n"),
			),
			{
				type: "multipart/related",
				childNodes: [
					{ part: "1", type: "text/html", encoding: "7bit", size: 19 },
					{
						part: "2",
						type: "image/png",
						encoding: "base64",
						size: MAX_DESCRIBED_BODY_BYTES,
						disposition: "inline",
						id: "<one>",
					},
				],
			},
		);

		assert.equal((await describeBody(messageId)).body, undefined);
	});
});

describe("the whole text of a message", () => {
	const ids = { accountConfigId: "cfg", accountId: "acc", messageId: "msg" };
	const part = (partPath: string, mediaSubtype: string) => ({
		partPath,
		mediaType: "TEXT",
		mediaSubtype,
		isMultipart: false,
	});

	const textOf = async (plain: string | undefined, html: string) => {
		const stored = new Map([
			["1", plain],
			["2", html],
		]);
		return readMessageText(
			{
				retrieveBodyPart: async (_config, _account, _message, partPath) => {
					const content = stored.get(partPath);
					return content === undefined ? null : Buffer.from(content);
				},
			},
			ids,
			[part("1", "plain"), part("2", "html")],
		);
	};

	it("is the plain text as it was written, however long", async () => {
		const long = `  indented\n${"a line of text\n".repeat(100_000)}`;

		assert.deepEqual(await textOf(long, "<p>other</p>"), {
			state: "Ready",
			source: "Plain",
			text: long,
		});
	});

	it("comes from the HTML when the plain text is blank", async () => {
		assert.deepEqual(await textOf(" \r\n", "<p>Hello<br>there</p>"), {
			state: "Ready",
			source: "Html",
			text: "Hello\nthere",
		});
	});

	it("is none when neither part says anything", async () => {
		assert.deepEqual(await textOf("", '<img src="cid:one">'), {
			state: "Ready",
			source: "None",
			text: "",
		});
	});

	it("names the part that storage does not hold", async () => {
		assert.deepEqual(await textOf(undefined, "<p>x</p>"), {
			state: "Missing",
			partPath: "1",
		});
	});
});
