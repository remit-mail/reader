import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	type AccountPurgeEvent,
	processAccountPurgeEvent,
} from "@remit/account-worker/process";
import type { MailboxItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	createSqliteCascadeDeleter,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	runDrizzleAccountConfigErase,
	sqliteDatabasePathsFromEnv,
	syncStores,
} from "@remit/drizzle-service";
import type { FakeImapConnection } from "@remit/mailbox-service/test-helpers/fake-imap";
import { sql } from "drizzle-orm";
import type { WorkerEvent } from "./events.js";
import { processEvent } from "./processor.js";
import {
	mail,
	openStore,
	unnamedMail,
	type World,
} from "./test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;
let databases: Awaited<ReturnType<typeof openSqliteDatabases>>;
let cascadeDelete: Awaited<ReturnType<typeof createSqliteCascadeDeleter>>;
let files: string;

before(async () => {
	store = await openStore();
	const paths = sqliteDatabasePathsFromEnv();
	databases = await openSqliteDatabases(paths);
	cascadeDelete = await createSqliteCascadeDeleter(paths);
	files = process.env.STORAGE_LOCAL_PATH ?? "";
	await mkdir(files, { recursive: true });
});

after(async () => {
	await databases.close();
	store.close();
});

const jobOf = (w: World, event: Record<string, unknown>): WorkerEvent =>
	({
		accountId: w.account.accountId,
		eventId: randomUUID(),
		timestamp: Date.now(),
		...event,
	}) as WorkerEvent;

const mark = (w: World): Promise<void> =>
	w.client.account.markRemoved(w.account.accountId, Date.now());

/** Run an event and the jobs it queues, as the account worker does. */
const cleanUp = async (
	w: World,
	event: AccountPurgeEvent,
	client: World["client"] = w.client,
): Promise<void> => {
	const queue = recordingQueue();
	const deliver = (event: AccountPurgeEvent): Promise<void> =>
		processAccountPurgeEvent(event, {
			client,
			purgeQueue: queue.grouped,
			capabilities: {
				assertReady: async () => {},
				signOut: async () => {},
				invalidateContent: async () => {},
				deleteStoragePrefix: (prefix) => w.client.storage.deletePrefix(prefix),
				cascadeDelete,
				eraseAccountConfig: (removal, log) =>
					runDrizzleAccountConfigErase(
						syncStores(databases, NODE_SQLITE_LIMITS),
						removal,
						log,
					),
			},
		});
	await deliver(event);
	for (const { body } of queue.sent) await deliver(body as AccountPurgeEvent);
};

/** Remove the whole Remit account and run its whole clean-up. */
const eraseWhole = async (w: World): Promise<void> => {
	const { accountConfigId } = w.account;
	await w.client.accountConfig.update(accountConfigId, {
		deletedAt: Date.now(),
	});
	await cleanUp(w, { type: "FinalizeAccountDelete", accountConfigId });
	assert.deepEqual(await w.client.accountConfig.get([accountConfigId]), []);
};

/** Remove the mailbox and run its whole clean-up. */
const removeAndCleanUp = async (
	w: World,
	client?: World["client"],
): Promise<void> => {
	const { accountId, accountConfigId } = w.account;
	await mark(w);
	await cleanUp(
		w,
		{ type: "AccountDataPurge", accountId, accountConfigId },
		client,
	);
	assert.deepEqual(await w.client.account.get([accountId]), []);
};

/**
 * An import keeps the mailbox's id. Its first sync gives the folders new ones, and
 * stores the text of the mails under the keys that it had before.
 */
const importAgain = async (w: World): Promise<void> => {
	const { createdAt: _, updatedAt: __, ...input } = w.account;
	await w.client.account.create(input);
	await processEvent(
		jobOf(w, { type: "SYNC_MAILBOXES" }),
		w.ctx(),
		1,
		async () => 3,
	);
	const { accountId } = w.account;
	for (const { mailboxId } of await w.client.mailbox.listAllByAccount(
		accountId,
	)) {
		await w.sync(mailboxId);
		await processEvent(
			jobOf(w, await textJob(w, mailboxId)),
			w.ctx(),
			1,
			async () => 3,
		);
	}
};

const storedFiles = async (): Promise<string[]> =>
	(await readdir(files, { recursive: true, withFileTypes: true }))
		.filter((entry) => entry.isFile())
		.map((entry) => relative(files, join(entry.parentPath, entry.name)));

/** Whether this is a stored file, and not a row. */
const isFile = (one: string): boolean => !one.includes(" {");

/** Every row of the three databases, and every stored file. */
const held = async (): Promise<Set<string>> => {
	const all = new Set(await storedFiles());
	for (const db of [databases.app, databases.mail, databases.search]) {
		const tables = await db.all<{ name: string }>(
			sql`select name from sqlite_master where type = 'table' and name not like 'thread_message_fts_%'`,
		);
		for (const { name } of tables) {
			const rows = await db.all(sql.raw(`select * from "${name}"`));
			for (const row of rows) all.add(`${name} ${JSON.stringify(row)}`);
		}
	}
	return all;
};

/**
 * What does not go with a mailbox: the address book, and what is publicly known
 * about a sender's domain.
 */
const isShared = (row: string): boolean =>
	/^(address|domain_registration) /.test(row);

/** The address book does go with the whole Remit account. */
const isPublic = (row: string): boolean => /^domain_registration /.test(row);

/**
 * Run a job, and `remove` once in the middle of it: where it calls `halfway`.
 * Whatever is stored after that is stored too late. Every file that is there then
 * has to stay.
 */
const storedAfter = async (
	w: World,
	remove: () => Promise<void>,
	event: Record<string, unknown>,
	arrange: (halfway: () => Promise<void>) => Parameters<World["ctx"]>[0],
	stays = isShared,
): Promise<string[]> => {
	let atRemoval: Promise<Set<string>> | undefined;
	const halfway = async (): Promise<void> => {
		atRemoval ??= remove().then(held);
		await atRemoval;
	};
	await processEvent(
		jobOf(w, event),
		w.ctx(arrange(halfway)),
		1,
		async () => 3,
	);
	assert.ok(atRemoval, "the job never came to the point of the removal");
	assert.deepEqual(
		w.logs.filter(({ level }) => level === "error"),
		[],
	);
	const before = await atRemoval;
	const left = new Set(await storedFiles());
	assert.deepEqual(
		[...before].filter((one) => isFile(one) && !left.has(one)),
		[],
	);
	return [...(await held())].filter((one) => !before.has(one) && !stays(one));
};

const connectedBy = (
	w: World,
	change: (connection: FakeImapConnection) => void,
) => {
	const connection = w.imap.connection();
	change(connection);
	return {
		pool: w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		})),
	};
};

const inboxWith = async (w: World, mails: number): Promise<MailboxItem> => {
	const inbox = await w.folder("INBOX");
	for (let i = 0; i < mails; i += 1) {
		w.imap.deliver("INBOX", mail(`<${randomUUID()}@example.com>`));
	}
	return inbox;
};

const textJob = async (w: World, mailboxId: string) => {
	const messages = (await w.client.message.listAllByMailbox(mailboxId)).map(
		({ messageId, uid }) => ({ messageId, uid }),
	);
	return {
		type: "SYNC_MESSAGE_BODY",
		mailboxId,
		messageIds: messages.map(({ messageId }) => messageId),
		messages,
	};
};

const removals: [string, (w: World) => Promise<void>][] = [
	["is removed", mark],
	["is removed and cleaned up", (w) => removeAndCleanUp(w)],
	[
		"is removed, cleaned up and imported again",
		async (w) => {
			await removeAndCleanUp(w);
			await importAgain(w);
		},
	],
];

for (const [happens, remove] of removals) {
	describe(`a mailbox that ${happens} while it is syncing`, () => {
		it("gets no mail of a batch that was still being read", async () => {
			const w = await store.world();
			const { mailboxId } = await inboxWith(w, 3);

			const late = await storedAfter(
				w,
				() => remove(w),
				{ type: "SYNC_MESSAGES", mailboxId },
				(halfway) =>
					connectedBy(w, (connection) => {
						const { fetchMessages } = connection;
						connection.fetchMessages = async (uids) => {
							const rows = await fetchMessages(uids);
							await halfway();
							return rows;
						};
					}),
			);

			assert.deepEqual(late, []);
		});

		it("gets no text that was still being read", async () => {
			const w = await store.world();
			const inbox = await w.folder("INBOX");
			await w.message(inbox);

			const late = await storedAfter(
				w,
				() => remove(w),
				await textJob(w, inbox.mailboxId),
				(halfway) =>
					connectedBy(w, (connection) => {
						const { fetchMessageBodies } = connection;
						connection.fetchMessageBodies = async function* (uids) {
							for await (const row of fetchMessageBodies.call(
								connection,
								uids,
							)) {
								await halfway();
								yield row;
							}
						};
					}),
			);

			assert.deepEqual(late, []);
		});

		it("gets no folder that remit adds after reading them all", async () => {
			const w = await store.world();
			await w.folder("INBOX");

			const late = await storedAfter(
				w,
				() => remove(w),
				{ type: "SYNC_MAILBOXES", explicitRequest: true },
				(halfway) =>
					connectedBy(w, (connection) => {
						const { readMailboxStatus } = connection;
						connection.readMailboxStatus = async (path) => {
							const status = await readMailboxStatus(path);
							await halfway();
							return status;
						};
					}),
			);

			assert.deepEqual(late, []);
		});

		it("gets no folder that was still being read", async () => {
			const w = await store.world();
			for (const path of ["INBOX", "Archive", "Receipts"]) {
				w.imap.addFolder(path);
			}

			const late = await storedAfter(
				w,
				() => remove(w),
				{ type: "SYNC_MAILBOXES", explicitRequest: true },
				(halfway) =>
					connectedBy(w, (connection) => {
						const { readMailboxStatus } = connection;
						connection.readMailboxStatus = async (path) => {
							const status = await readMailboxStatus(path);
							await halfway();
							return status;
						};
					}),
			);

			assert.deepEqual(late, []);
		});
	});
}

describe("a mailbox that is cleaned up while a sync is storing", () => {
	for (const [removed, remove, stays] of [
		["alone", removeAndCleanUp, isShared],
		["with the whole Remit account", eraseWhole, isPublic],
	] as const)
		it(`gets no more mail of that batch when it goes ${removed}`, async () => {
			const w = await store.world();
			const { mailboxId } = await inboxWith(w, 30);
			let saves = 0;

			const late = await storedAfter(
				w,
				() => remove(w),
				{ type: "SYNC_MESSAGES", mailboxId },
				(halfway) => {
					const { message } = w.client;
					const slowed: typeof message = Object.create(message);
					slowed.saveSighted = async (write) => {
						saves += 1;
						if (saves >= 5) await halfway();
						return message.saveSighted(write);
					};
					return { client: { ...w.client, message: slowed } };
				},
				stays,
			);

			assert.ok(saves > 10);
			assert.deepEqual(late, []);
		});

	it("gets no folder that remit was about to add", async () => {
		const w = await store.world();
		await w.folder("INBOX");

		const late = await storedAfter(
			w,
			() => removeAndCleanUp(w),
			{ type: "SYNC_MAILBOXES", explicitRequest: true },
			(halfway) => {
				const { mailbox } = w.client;
				const slowed: typeof mailbox = Object.create(mailbox);
				slowed.listAllByAccount = async (accountId) => {
					const folders = await mailbox.listAllByAccount(accountId);
					await halfway();
					return folders;
				};
				return { client: { ...w.client, mailbox: slowed } };
			},
		);

		assert.deepEqual(late, []);
	});

	/** Takes the text of one mail, and runs `remove` right after its first file. */
	const removedAfterFirstFile = async (
		remove: (w: World) => Promise<void>,
	): Promise<string[]> => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await w.message(inbox);
		return storedAfter(
			w,
			() => remove(w),
			await textJob(w, inbox.mailboxId),
			(halfway) => {
				const { storage } = w.client;
				return {
					client: {
						...w.client,
						storage: {
							...storage,
							storeMessageBody: async (params) => {
								const stored = await storage.storeMessageBody(params);
								await halfway();
								return stored;
							},
						},
					},
				};
			},
		);
	};

	it("gets nothing more of a text whose first file is stored", async () => {
		assert.deepEqual(await removedAfterFirstFile(removeAndCleanUp), []);
	});

	it("keeps its files and rows when it was imported again meanwhile", async () => {
		const late = await removedAfterFirstFile(async (w) => {
			await removeAndCleanUp(w);
			await importAgain(w);
			assert.equal(
				(await storedFiles()).some((file) =>
					file.includes(w.account.accountId),
				),
				true,
			);
		});

		// The text to search by is the same mail's, and is saved before the job looks.
		assert.deepEqual(
			late.filter((one) => !one.startsWith("message_search_text ")),
			[],
		);
	});
});

type FolderChange = (imap: World["imap"], path: string) => void;

const folderChanges: [string, FolderChange][] = [
	["was deleted", (imap, path) => imap.removeFolder(path)],
	["was renamed", (imap, path) => imap.renameFolder(path, `${path} 2`)],
	[
		"only holds folders now",
		(imap, path) => {
			imap.removeFolder(path);
			imap.addFolder(path, { attributes: ["\\Noselect"] });
		},
	],
];

/**
 * A folder that another mail program changed, with a mail of each kind: with and
 * without a Message-ID, with and without its text, and one that is on its way into
 * the folder and one out of it. Gives the ids of the mail that has neither.
 */
const changedFolder = async (
	w: World,
	change: FolderChange,
	path = "Projects",
): Promise<{ messageId: string; threadMessageId: string }> => {
	const { accountId, accountConfigId } = w.account;
	const inbox = await w.folder("INBOX");
	const folder = await w.folder(path);
	const coming = await w.message(inbox);
	const leaving = await w.message(folder);
	await w.message(folder);
	await w.unnamedMessage(folder);
	await processEvent(
		jobOf(w, await textJob(w, folder.mailboxId)),
		w.ctx(),
		1,
		async () => 3,
	);
	await w.message(folder);
	const uid = w.imap.deliver(path, unnamedMail("a mail of another length"));
	await w.sync(folder.mailboxId);
	const mails = await w.client.message.listAllByMailbox(folder.mailboxId);
	assert.equal(mails.length, 5);
	const plain = mails.find((one) => one.uid === uid);
	assert.ok(plain && plain.bodyStorageKey === undefined);
	const { messageId } = plain;
	const [listing] = await w.client.threadMessage.findAllByMessageId(
		accountConfigId,
		messageId,
	);
	assert.ok(listing);
	for (const [mail, from, to] of [
		[coming, inbox, folder],
		[leaving, folder, inbox],
	] as const) {
		await w.client.messageMove.moveMessage(
			accountConfigId,
			mail.messageId,
			to.mailboxId,
			accountId,
			from.mailboxId,
		);
	}
	change(w.imap, path);
	await processEvent(
		jobOf(w, { type: "SYNC_MAILBOXES", explicitRequest: true }),
		w.ctx(),
		1,
		async () => 3,
	);
	return { messageId, threadMessageId: listing.threadMessageId };
};

const own = (rows: Iterable<string>): string[] =>
	[...rows].filter((row) => !isShared(row)).sort();

for (const [happened, change] of folderChanges) {
	describe(`an account with a folder that ${happened}`, () => {
		it("takes along what belongs to it", async () => {
			const w = await store.world();
			const before = await held();
			await changedFolder(w, change);

			await removeAndCleanUp(w);

			assert.deepEqual(
				own(await held()).filter((row) => !before.has(row)),
				[],
			);
		});

		it("takes along what belongs to it with the whole Remit account", async () => {
			const other = await store.world();
			await changedFolder(other, change);
			const before = await held();
			const w = await store.world();
			const { accountConfigId } = w.account;
			await changedFolder(w, change);
			const second = await store.world(accountConfigId);
			const { messageId } = await changedFolder(second, change);
			await databases.mail.run(
				sql`delete from thread_message where message_id = ${messageId}`,
			);

			await eraseWhole(w);

			const left = (rows: Set<string>) =>
				[...rows].filter((row) => !isPublic(row)).sort();
			assert.deepEqual(left(await held()), left(before));
		});

		it("leaves alone what belongs to another account", async () => {
			const other = await store.world();
			await changedFolder(other, change);
			const ofOthers = await held();
			const kept = await store.world();
			const { accountConfigId } = kept.account;
			await changedFolder(kept, change);
			const before = await held();
			const w = await store.world(accountConfigId);
			const plain = await changedFolder(w, change);

			await removeAndCleanUp(w);

			const after = await held();
			assert.deepEqual(
				own(before).filter((row) => !after.has(row)),
				[],
			);
			assert.ok(await w.row(plain.messageId));
			// It doesn't say which of the two accounts it is of.
			assert.deepEqual(
				own(after).filter(
					(row) =>
						!before.has(row) &&
						!row.includes(plain.messageId) &&
						!row.includes(plain.threadMessageId),
				),
				[],
			);

			await removeAndCleanUp(kept);
			assert.deepEqual(
				own(await held()).filter(
					(row) => !ofOthers.has(row) && !row.startsWith("account_config "),
				),
				[],
			);
		});
	});
}

describe("a last account that is removed", () => {
	it("takes along what belongs to it while the other one is removed too", async () => {
		const before = await held();
		const w = await store.world();
		const other = await store.world(w.account.accountConfigId);
		const [, change] = folderChanges[0] ?? assert.fail();
		await changedFolder(w, change);
		await changedFolder(other, change);
		await mark(other);
		const message: typeof w.client.message = Object.create(w.client.message);
		message.deleteWithoutFolder = async (messageIds) => {
			await w.client.message.deleteWithoutFolder(messageIds);
			await removeAndCleanUp(other);
		};

		await removeAndCleanUp(w, { ...w.client, message });

		assert.deepEqual(
			own(await held()).filter(
				(row) => !before.has(row) && !row.startsWith("account_config "),
			),
			[],
		);
	});

	it("leaves alone what belongs to an account that is added meanwhile", async () => {
		const w = await store.world();
		const [, change] = folderChanges[0] ?? assert.fail();
		await changedFolder(w, change);
		const message: typeof w.client.message = Object.create(w.client.message);
		let added: string | undefined;
		message.listWithoutFolder = async (...args) => {
			const page = await w.client.message.listWithoutFolder(...args);
			if (added === undefined) {
				const next = await store.world(w.account.accountConfigId);
				added = (await changedFolder(next, change)).messageId;
			}
			return page;
		};

		await removeAndCleanUp(w, { ...w.client, message });

		assert.ok(added);
		assert.ok(await w.row(added));
	});
});
