import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import { deriveMessageId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { ConnectionState } from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	runDrizzleCascadeDelete,
	type SqliteStores,
	syncStores,
} from "@remit/drizzle-service";
import {
	createShippedSqliteFiles,
	savingAccountConfig,
} from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import { sql } from "drizzle-orm";
import type { DeletionCapabilities } from "../deletion-port.js";
import type { AccountDataPurgeFinalizeEvent } from "../events.js";
import {
	type AccountPurgeEvent,
	processAccountPurgeEvent,
} from "../process.js";

const ACCOUNT_CONFIG_ID = "cfg-1";

describe("the purge of a removed mailbox, over SQLite", () => {
	let directory: string;
	let databases: Awaited<ReturnType<typeof openSqliteDatabases>>;
	let stores: SqliteStores;
	let repos: ReturnType<typeof composeSqliteRepositories>;
	let message: (typeof repos)["message"];
	let queue: ReturnType<typeof recordingQueue>;
	let cascadeDelete: DeletionCapabilities["cascadeDelete"];
	let invalidateContent: DeletionCapabilities["invalidateContent"];
	let deleteStoragePrefix: DeletionCapabilities["deleteStoragePrefix"];

	before(async () => {
		directory = await mkdtemp(join(tmpdir(), "remit-account-purge-"));
		databases = await openSqliteDatabases(createShippedSqliteFiles(directory));
		stores = syncStores(databases, NODE_SQLITE_LIMITS);
		repos = composeSqliteRepositories(stores, messageObjectsInMemory());
		savingAccountConfig(stores.app.db, repos.account, "create");
	});

	after(async () => {
		await databases.close();
		await rm(directory, { recursive: true });
	});

	beforeEach(() => {
		queue = recordingQueue();
		message = Object.create(repos.message);
		cascadeDelete = (entities, log) =>
			runDrizzleCascadeDelete(stores, entities, log);
		invalidateContent = async () => {};
		deleteStoragePrefix = async () => {};
	});

	const deliver = (event: AccountPurgeEvent): Promise<void> =>
		processAccountPurgeEvent(event, {
			client: { ...repos, message } as unknown as RemitClient,
			purgeQueue: queue.grouped,
			capabilities: {
				assertReady: async () => {},
				signOut: async () => {},
				invalidateContent,
				deleteStoragePrefix,
				cascadeDelete,
				eraseAccountConfig: async () => {},
			},
		});

	/** Run the fanout and give back the jobs it queued. */
	const jobsFor = async (accountId: string) => {
		await deliver({
			type: "AccountDataPurge",
			accountId,
			accountConfigId: ACCOUNT_CONFIG_ID,
		});
		const jobs = queue.sent.map(
			({ body }) => body as AccountDataPurgeFinalizeEvent,
		);
		const container = jobs.pop();
		assert.equal(container?.kind, "container");
		return { subtrees: jobs, container };
	};

	const connect = async (accountId: string): Promise<string> => {
		await repos.account.create({
			accountId,
			accountConfigId: ACCOUNT_CONFIG_ID,
			username: accountId,
			email: `${accountId}@example.com`,
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
		const created = await repos.mailbox.create({
			accountId,
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: "INBOX",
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
		});
		assert.equal(created.outcome, "Created");
		return created.mailbox.mailboxId;
	};

	/** Store a mail the way a sync does: the message, and then its listing. */
	const storeMessage = async (
		accountId: string,
		mailboxId: string,
		uid: number,
	): Promise<string> => {
		const messageIdValue = `<${uid}@example.com>`;
		const messageId = deriveMessageId(accountId, messageIdValue);
		await repos.message.saveSighted({
			message: {
				messageId,
				mailboxId,
				uid,
				sequenceNumber: uid,
				rfc822Size: 1,
				internalDate: uid,
			},
			claim: { kind: "Create" },
			envelope: {
				dateValue: uid,
				dateRaw: "",
				subject: `mail of ${accountId}`,
				messageIdValue,
			},
			references: [],
			addresses: [],
			bodyParts: [],
		});
		return messageId;
	};
	const storeMail = async (
		accountId: string,
		mailboxId: string,
		uid: number,
	): Promise<void> => {
		await repos.threadMessage.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			threadId: `thread-${accountId}-${uid}`,
			messageId: await storeMessage(accountId, mailboxId, uid),
			mailboxId,
			uid,
			referenceOrder: 0,
			internalDate: uid,
			sentDate: uid,
			subject: `mail of ${accountId}`,
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
	};

	/** A mailbox with this many mails, and the id of its folder. */
	const mailboxWith = async (
		accountId: string,
		mails: number,
	): Promise<string> => {
		const mailboxId = await connect(accountId);
		for (let uid = 1; uid <= mails; uid += 1) {
			await storeMail(accountId, mailboxId, uid);
		}
		return mailboxId;
	};

	/** Every row of the three databases that says whose it is, by its text. */
	const heldOf = async (text: string): Promise<string[]> => {
		const held: string[] = [];
		for (const { db } of [stores.app, stores.mail, stores.search]) {
			const tables = await db.all<{ name: string }>(
				sql`select name from sqlite_master where type = 'table' and name not like 'thread_message_fts_%'`,
			);
			for (const { name } of tables) {
				const rows = await db.all(sql.raw(`select * from "${name}"`));
				held.push(
					...rows
						.map((row) => `${name} ${JSON.stringify(row)}`)
						.filter((row) => row.includes(text)),
				);
			}
		}
		return held.sort();
	};

	const messagesIn = async (mailboxId: string): Promise<number> =>
		(await repos.message.listAllByMailbox(mailboxId)).length;

	const nothingIsLeftOf = async (
		accountId: string,
		mailboxId: string,
	): Promise<void> => {
		assert.deepEqual(await heldOf(accountId), []);
		assert.deepEqual(await heldOf(mailboxId), []);
	};

	it("takes the mail of a batch that failed for good", async () => {
		const mailboxId = await mailboxWith("failed-batch", 3);
		await repos.account.markRemoved("failed-batch", 1);
		const { container } = await jobsFor("failed-batch");

		await deliver(container);

		await nothingIsLeftOf("failed-batch", mailboxId);
	});

	it("takes the mail of a folder that the mail server no longer has", async () => {
		const mailboxId = await mailboxWith("gone-folder", 2);
		await repos.mailbox.deleteOnceEmpty({
			accountId: "gone-folder",
			mailboxId,
			fullPath: "INBOX",
		});
		await repos.account.markRemoved("gone-folder", 1);
		const { container } = await jobsFor("gone-folder");

		await deliver(container);

		await nothingIsLeftOf("gone-folder", mailboxId);
	});

	it("takes the mail a running sync stored after the list was made, also when it is not listed yet", async () => {
		const mailboxId = await mailboxWith("late-sync", 1);
		await repos.account.markRemoved("late-sync", 1);
		const { subtrees, container } = await jobsFor("late-sync");
		await storeMail("late-sync", mailboxId, 2);
		await storeMessage("late-sync", mailboxId, 3);

		for (const job of [...subtrees, container]) await deliver(job);

		await nothingIsLeftOf("late-sync", mailboxId);
	});

	it("takes the mail a running sync stored between the last look in the folders and their delete", async () => {
		const mailboxId = await mailboxWith("last-moment", 1);
		await repos.account.markRemoved("last-moment", 1);
		const { container } = await jobsFor("last-moment");
		const deleteRows = cascadeDelete;
		cascadeDelete = async (entities, log) => {
			if (entities.some(({ entityType }) => entityType === "Mailbox")) {
				await storeMail("last-moment", mailboxId, 2);
			}
			await deleteRows(entities, log);
		};

		await deliver(container);

		await nothingIsLeftOf("last-moment", mailboxId);
	});

	it("deletes a large mailbox in batches, and goes on where a stop left it", async () => {
		const mailboxId = await mailboxWith("large", 250);
		const siblingId = await mailboxWith("sibling", 2);
		const siblingRows = await heldOf("sibling");
		await repos.account.markRemoved("large", 1);
		const listed = await stores.mail.db.all(
			sql`select message_id as messageId, thread_message_id as threadMessageId
				from thread_message where mailbox_id = ${mailboxId}`,
		);
		const { subtrees, container } = await jobsFor("large");
		const items = subtrees.map((job) =>
			job.kind === "subtrees" ? job.items : [],
		);
		assert.deepEqual(
			items.map(({ length }) => length),
			[100, 100, 50],
		);
		assert.deepEqual(new Set(items.flat()), new Set(listed));
		const wholeDelete = cascadeDelete;
		const batches: number[] = [];
		cascadeDelete = async (entities, log) => {
			if (batches.length === 2) throw new Error("the box went away");
			batches.push(
				entities.filter(({ entityType }) => entityType === "Message").length,
			);
			await wholeDelete(entities, log);
		};

		await assert.rejects(deliver(container), /the box went away/);
		assert.deepEqual(batches, [100, 100]);
		assert.equal(await messagesIn(mailboxId), 50);
		assert.equal((await repos.account.get(["large"])).length, 1);

		cascadeDelete = wholeDelete;
		await deliver(container);
		await nothingIsLeftOf("large", mailboxId);

		queue.sent.length = 0;
		await deliver({
			type: "AccountDataPurge",
			accountId: "large",
			accountConfigId: ACCOUNT_CONFIG_ID,
		});
		assert.deepEqual(queue.sent, []);

		// The batches can still come, on a queue that keeps no order.
		for (const job of subtrees) await deliver(job);
		await nothingIsLeftOf("large", mailboxId);
		assert.deepEqual(await heldOf("sibling"), siblingRows);
		assert.equal(await messagesIn(siblingId), 2);
	});

	it("leaves a mailbox alone that was imported again, whichever job comes twice", async () => {
		await mailboxWith("imported", 2);
		await repos.account.markRemoved("imported", 1);
		const { subtrees, container } = await jobsFor("imported");
		for (const job of [...subtrees, container]) await deliver(job);

		// An import keeps the account id, and a mail's id comes from it.
		const mailboxId = await mailboxWith("imported", 2);
		const imported = await heldOf("imported");

		for (const job of [...subtrees, container]) {
			await assert.rejects(deliver(job), /not marked as removed/);
		}
		assert.deepEqual(await heldOf("imported"), imported);
		assert.equal(await messagesIn(mailboxId), 2);
	});

	it("leaves a mailbox alone that was imported again while its folders were deleted", async () => {
		await mailboxWith("during-folders", 1);
		await repos.account.markRemoved("during-folders", 1);
		const { container } = await jobsFor("during-folders");
		const deleteRows = cascadeDelete;
		let imported: string[] = [];
		deleteStoragePrefix = async () => {
			assert.deepEqual(imported, [], "the files of the import were deleted");
		};
		cascadeDelete = async (entities, log) => {
			await deleteRows(entities, log);
			if (entities.every(({ entityType }) => entityType !== "Mailbox")) return;
			// The second delivery ends the purge, and the person imports.
			cascadeDelete = deleteRows;
			await deliver(container);
			await mailboxWith("during-folders", 1);
			imported = await heldOf("during-folders");
		};

		await assert.rejects(deliver(container), /not marked as removed/);

		assert.notDeepEqual(imported, []);
		assert.deepEqual(await heldOf("during-folders"), imported);
	});

	it("leaves a mailbox alone that was imported again while its files were deleted", async () => {
		await mailboxWith("during-files", 1);
		await repos.account.markRemoved("during-files", 1);
		const { container } = await jobsFor("during-files");
		let imported: string[] = [];
		deleteStoragePrefix = async () => {
			// The second delivery ends the purge, and the person imports.
			deleteStoragePrefix = async () => {};
			await deliver(container);
			await mailboxWith("during-files", 1);
			imported = await heldOf("during-files");
		};

		await assert.rejects(deliver(container), /not marked as removed/);

		assert.notDeepEqual(imported, []);
		assert.deepEqual(await heldOf("during-files"), imported);
	});

	it("leaves a mailbox alone that was imported again between two reads of its mail", async () => {
		for (const [accountId, step] of [
			["during-read", "listWithoutFolder"],
			["during-delete", "deleteWithoutFolder"],
		] as const) {
			const mailboxId = await mailboxWith(accountId, 2);
			await repos.mailbox.delete(accountId, mailboxId);
			await repos.account.markRemoved(accountId, 1);
			const { container } = await jobsFor(accountId);
			let imported: string[] = [];
			const importAgain = async () => {
				// The second delivery ends the purge, and the person imports.
				message = Object.create(repos.message);
				await deliver(container);
				await mailboxWith(accountId, 2);
				imported = await heldOf(accountId);
			};
			message.listWithoutFolder = async (...args) => {
				const page = await repos.message.listWithoutFolder(...args);
				assert.equal(page.items.length, 2);
				if (step === "listWithoutFolder") await importAgain();
				return page;
			};
			message.deleteWithoutFolder = async (messageIds) => {
				assert.equal(step, "deleteWithoutFolder");
				await importAgain();
				await repos.message.deleteWithoutFolder(messageIds);
			};

			await assert.rejects(deliver(container), /not marked as removed/);

			assert.notDeepEqual(imported, []);
			assert.deepEqual(await heldOf(accountId), imported);
		}
	});

	it("deletes the files of this mailbox alone, before its row, and once", async () => {
		await mailboxWith("files", 1);
		await repos.account.markRemoved("files", 1);
		const { container } = await jobsFor("files");
		const deleted: string[] = [];
		invalidateContent = async (prefix) => {
			deleted.push(prefix);
		};
		deleteStoragePrefix = async (prefix) => {
			assert.equal((await repos.account.get(["files"])).length, 1);
			deleted.push(prefix);
		};

		await deliver(container);
		await deliver(container);

		assert.deepEqual(deleted, ["cfg-1/files", "accounts/cfg-1/files/"]);
	});

	it("takes the listing of a mail that is already gone", async () => {
		await mailboxWith("ghost", 1);
		const messageId = deriveMessageId("ghost", "<1@example.com>");
		await cascadeDelete(
			[
				{
					entityType: "Message",
					key: { accountConfigId: ACCOUNT_CONFIG_ID, messageId },
				},
			],
			noopLogger,
		);
		await repos.account.markRemoved("ghost", 1);
		const { container } = await jobsFor("ghost");

		await deliver(container);

		assert.deepEqual(await heldOf("thread-ghost-1"), []);
	});

	it("waits for the mark when the job overtakes it", async () => {
		const mailboxId = await mailboxWith("unmarked", 1);
		const { container } = await jobsFor("unmarked");

		await assert.rejects(deliver(container), /not marked as removed/);
		assert.equal(await messagesIn(mailboxId), 1);

		await repos.account.markRemoved("unmarked", 1);
		await deliver(container);
		await nothingIsLeftOf("unmarked", mailboxId);
	});
});
