import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { CreateMessageInput, SightedMailWrite } from "@remit/data-ports";
import type { StorageService } from "@remit/storage-service";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import type { SqliteHandle } from "../sqlite.js";
import {
	createSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { createTestDb, randomId } from "../test-db.js";
import { savedAccount, sharedDatabases } from "../test-sqlite.js";
import { mailboxCreated } from "./test-helpers.js";

const ACCOUNT_CONFIG_ID = "cfg-objects";

const withOnePart = (message: CreateMessageInput): SightedMailWrite => ({
	message,
	claim: { kind: "Create" },
	envelope: { dateValue: message.internalDate, dateRaw: "" },
	references: [],
	addresses: [],
	bodyParts: [
		{
			partPath: "1",
			parentPartPath: null,
			mediaType: "TEXT",
			mediaSubtype: "plain",
			transferEncoding: "7BIT",
			sizeOctets: 4,
			isMultipart: false,
			parameters: [],
		},
	],
});

describe("message objects follow the last row that references them", () => {
	let db: Db;
	let immediate: SqliteHandle["immediate"];
	let close: () => Promise<void>;
	let directory: string;
	let storage: StorageService;
	let failDeletesAfter = Number.POSITIVE_INFINITY;
	let repos: SqliteRepositories;
	let deleteCalls: number[] = [];
	let onDelete = async () => {};

	before(async () => {
		({ db, immediate, close } = await createTestDb());
		directory = mkdtempSync(join(tmpdir(), "message-objects-"));
		storage = createFilesystemStorageService(directory);
		const counted: Pick<StorageService, "deleteKeys"> = {
			deleteKeys: async (keys) => {
				deleteCalls.push(keys.length);
				if (failDeletesAfter <= 0) throw new Error("storage went away");
				failDeletesAfter -= 1;
				await onDelete();
				await storage.deleteKeys(keys);
			},
		};
		repos = createSqliteRepositories(
			sharedDatabases({ db, immediate }),
			NODE_SQLITE_LIMITS,
			{
				storage: counted,
			},
		);
	});

	after(async () => {
		await close();
		rmSync(directory, { recursive: true, force: true });
	});

	const folder = async (accountId: string, fullPath: string) =>
		mailboxCreated(
			await repos.mailbox.create({
				accountId: await savedAccount(db, accountId),
				namespaceType: "personal",
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath,
				uidValidity: 1,
				uidNext: 1,
				highestModseq: "0",
				messageCount: 0,
				unseenCount: 0,
				deletedCount: 0,
				totalSize: 0,
				lastSyncUid: 0,
				highWaterMarkUid: 0,
				lastMessageSyncAt: 0,
				statusRefused: false,
			}),
		);

	const message = async (
		accountId: string,
		mailboxId: string,
		uid: number,
		body: { from?: string } = {},
	) => {
		const messageId = randomId();
		const owner = body.from ?? messageId;
		const stored = await storage.storeMessageBody({
			accountConfigId: ACCOUNT_CONFIG_ID,
			accountId,
			messageId: owner,
			content: Buffer.from(`body of ${owner}`),
		});
		await storage.storeBodyPart({
			accountConfigId: ACCOUNT_CONFIG_ID,
			accountId,
			messageId,
			partPath: "1",
			content: Buffer.from("part"),
		});
		await repos.message.saveSighted(
			withOnePart({
				messageId,
				mailboxId,
				uid,
				sequenceNumber: uid,
				rfc822Size: 10,
				internalDate: 1700000000000,
				bodyStorageKey: stored.uri,
			}),
		);
		return { messageId, accountId, bodyStorageKey: stored.uri };
	};

	const part = (row: { accountId: string; messageId: string }) =>
		storage.retrieveBodyPart(
			ACCOUNT_CONFIG_ID,
			row.accountId,
			row.messageId,
			"1",
		);

	test("a copy sharing the source's body keeps it until the copy goes too", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const source = await message(accountId, inbox.mailboxId, 1);
		const copy = await message(accountId, inbox.mailboxId, 2, {
			from: source.messageId,
		});
		assert.equal(copy.bodyStorageKey, source.bodyStorageKey);

		await repos.message.delete(source.messageId, "MayReturn");

		assert.ok(await storage.retrieve(copy.bodyStorageKey));
		assert.ok(await part(copy));

		await repos.message.delete(copy.messageId, "MayReturn");

		assert.equal(await storage.exists(copy.bodyStorageKey), false);
		assert.equal(await part(copy), null);
		assert.equal(await part(source), null);
	});

	test("a placement that no longer matches keeps the row and its objects", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const kept = await message(accountId, inbox.mailboxId, 1);

		const { messageId } = kept;
		await repos.message.deleteErased(
			inbox.mailboxId,
			[{ messageId, uid: 2 }],
			"MayReturn",
		);
		assert.ok(await storage.retrieve(kept.bodyStorageKey));

		await repos.message.deleteErased(
			inbox.mailboxId,
			[{ messageId, uid: 1 }],
			"MayReturn",
		);
		assert.equal(await storage.exists(kept.bodyStorageKey), false);
	});

	test("a body stored under the key shape without an account config removes its message prefix", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const messageId = randomId();
		const legacy = join(
			directory,
			"accounts",
			accountId,
			"messages",
			messageId,
		);
		mkdirSync(join(legacy, "parts"), { recursive: true });
		writeFileSync(join(legacy, "body.eml"), "legacy");
		writeFileSync(join(legacy, "parts", "1"), "part");
		await repos.message.saveSighted(
			withOnePart({
				messageId,
				mailboxId: inbox.mailboxId,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 10,
				internalDate: 1700000000000,
				bodyStorageKey: `file://${join(legacy, "body.eml")}`,
			}),
		);

		await repos.message.delete(messageId, "MayReturn");

		assert.equal(existsSync(legacy), false);
	});

	test("a folder delete that fails part way has already removed the batches it finished", async () => {
		const accountId = randomId();
		const doomed = await folder(accountId, "Doomed");
		const rows = [];
		for (let uid = 1; uid <= 101; uid += 1) {
			rows.push(await message(accountId, doomed.mailboxId, uid));
		}
		failDeletesAfter = 1;

		await assert.rejects(
			repos.mailbox.deleteMailboxWithMail(accountId, doomed.mailboxId),
			/storage went away/,
		);
		failDeletesAfter = Number.POSITIVE_INFINITY;

		const gone = await Promise.all(
			rows.map((row) => storage.exists(row.bodyStorageKey)),
		);
		assert.equal(gone.filter((exists) => !exists).length, 100);
	});

	const gone = async (
		rows: readonly {
			accountId: string;
			messageId: string;
			bodyStorageKey: string;
		}[],
	) => {
		for (const row of rows) {
			assert.equal(await storage.exists(row.bodyStorageKey), false);
			assert.equal(await part(row), null);
		}
	};

	test("deleting many messages makes one storage call per batch and keeps a body a copy shares", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const rows = [];
		for (let uid = 1; uid <= 300; uid += 1) {
			rows.push(await message(accountId, inbox.mailboxId, uid));
		}
		const [shared, ...unshared] = rows;
		const copy = await message(accountId, inbox.mailboxId, 301, {
			from: shared.messageId,
		});
		deleteCalls = [];

		await repos.message.deleteMany(
			rows.map((row) => row.messageId),
			"MayReturn",
		);

		assert.equal(deleteCalls.length, 3);
		assert.ok(await storage.retrieve(copy.bodyStorageKey));
		assert.ok(await part(copy));
		await gone(unshared);
	});

	test("a folder delete makes one storage call per batch and removes every object", async () => {
		const accountId = randomId();
		const doomed = await folder(accountId, "Archive");
		const rows = [];
		for (let uid = 1; uid <= 250; uid += 1) {
			rows.push(await message(accountId, doomed.mailboxId, uid));
		}
		deleteCalls = [];

		await repos.mailbox.deleteMailboxWithMail(accountId, doomed.mailboxId);

		assert.equal(deleteCalls.length, 3);
		await gone(rows);
	});

	/** Its raw file is stored and its row names none, as after a mail that can't be read. */
	const quarantined = async (
		accountId: string,
		mailboxId: string,
		uid: number,
		messageId = randomId(),
	) => {
		const { uri } = await storage.storeMessageBody({
			accountConfigId: ACCOUNT_CONFIG_ID,
			accountId,
			messageId,
			content: Buffer.from(`body of ${messageId}`),
		});
		await repos.message.saveSighted(
			withOnePart({
				messageId,
				mailboxId,
				uid,
				sequenceNumber: uid,
				rfc822Size: 10,
				internalDate: 1700000000000,
			}),
		);
		await repos.threadMessage.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			threadId: randomId(),
			messageId,
			mailboxId,
			uid,
			referenceOrder: 0,
			internalDate: 1700000000000,
			sentDate: 1700000000000,
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
		return { messageId, uri };
	};

	test("the file of a mail without a key goes with that mail alone", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const removed = await quarantined(accountId, inbox.mailboxId, 1);
		const kept = await quarantined(accountId, inbox.mailboxId, 2);

		await repos.message.deleteErased(
			inbox.mailboxId,
			[{ messageId: removed.messageId, uid: 3 }],
			"MayReturn",
		);
		assert.ok(await storage.exists(removed.uri));

		await repos.message.deleteErased(
			inbox.mailboxId,
			[{ messageId: removed.messageId, uid: 1 }],
			"MayReturn",
		);
		assert.equal(await storage.exists(removed.uri), false);
		assert.ok(await storage.exists(kept.uri));
	});

	test("a source that came back without a key leaves the file its copy uses", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const source = await message(accountId, inbox.mailboxId, 1);
		const copy = await message(accountId, inbox.mailboxId, 2, {
			from: source.messageId,
		});
		await repos.message.delete(source.messageId, "MayReturn");
		await quarantined(accountId, inbox.mailboxId, 3, source.messageId);

		await repos.message.delete(source.messageId, "MayReturn");
		assert.ok(await storage.exists(copy.bodyStorageKey));

		await repos.message.delete(copy.messageId, "MayReturn");
		assert.equal(await storage.exists(copy.bodyStorageKey), false);
	});

	test("a copy from before the storage moved keeps the file its source uses", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const source = await message(accountId, inbox.mailboxId, 1);
		const copy = await message(accountId, inbox.mailboxId, 2, {
			from: source.messageId,
		});
		await repos.message.update(copy.messageId, {
			bodyStorageKey: copy.bodyStorageKey.replace(
				directory,
				"/srv/accounts/earlier",
			),
		});

		await repos.message.delete(source.messageId, "MayReturn");
		assert.ok(await storage.exists(source.bodyStorageKey));

		await quarantined(accountId, inbox.mailboxId, 3, source.messageId);
		await repos.message.delete(source.messageId, "MayReturn");
		assert.ok(await storage.exists(source.bodyStorageKey));

		await repos.message.delete(copy.messageId, "MayReturn");
		assert.equal(await storage.exists(source.bodyStorageKey), false);
	});

	test("the file of a mail in a hidden folder goes with the mail", async () => {
		const accountId = randomId();
		const old = await folder(accountId, "Old");
		const { messageId, uri } = await quarantined(accountId, old.mailboxId, 1);
		await repos.mailbox.deleteOnceEmpty(old);
		assert.deepEqual(await repos.mailbox.listAllByAccount(accountId), []);
		assert.ok(await storage.exists(uri));

		await repos.message.delete(messageId, "MayReturn");
		assert.equal(await storage.exists(uri), false);
	});

	test("a file goes only once its row is gone", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		const { messageId, uri } = await quarantined(accountId, inbox.mailboxId, 1);
		const rowsAtDelete: number[] = [];
		onDelete = async () => {
			rowsAtDelete.push((await repos.message.get([messageId])).length);
		};

		await repos.message.deleteErased(
			inbox.mailboxId,
			[{ messageId, uid: 1 }],
			"MayReturn",
		);
		onDelete = async () => {};
		assert.deepEqual(rowsAtDelete, [0]);
		assert.equal(await storage.exists(uri), false);
	});

	test("a copy keeps the file of its source when one storage is inside another", async () => {
		const accountId = randomId();
		const inbox = await folder(accountId, "INBOX");
		await message(accountId, inbox.mailboxId, 1);
		const source = await message(accountId, inbox.mailboxId, 2);
		const copy = await message(accountId, inbox.mailboxId, 3, {
			from: source.messageId,
		});
		const inner = source.bodyStorageKey.replace(
			directory,
			join(directory, "accounts", "zz"),
		);
		for (const { messageId } of [source, copy]) {
			await repos.message.update(messageId, { bodyStorageKey: inner });
		}

		await repos.message.delete(source.messageId, "MayReturn");
		assert.ok(await storage.exists(source.bodyStorageKey));

		await repos.message.delete(copy.messageId, "MayReturn");
		assert.equal(await storage.exists(source.bodyStorageKey), false);
	});
});
