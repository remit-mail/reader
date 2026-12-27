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
	openSqliteDatabases,
	sqliteDatabasePathsFromEnv,
} from "@remit/drizzle-service";
import type { FakeImapConnection } from "@remit/mailbox-service/test-helpers/fake-imap";
import { sql } from "drizzle-orm";
import type { WorkerEvent } from "./events.js";
import { processEvent } from "./processor.js";
import { mail, openStore, type World } from "./test-helpers/test-world.js";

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

/** Remove the mailbox and run its whole clean-up, as the account worker does. */
const removeAndCleanUp = async (w: World): Promise<void> => {
	const { accountId, accountConfigId } = w.account;
	const queue = recordingQueue();
	const deliver = (event: AccountPurgeEvent): Promise<void> =>
		processAccountPurgeEvent(event, {
			client: w.client,
			purgeQueue: queue.grouped,
			capabilities: {
				assertReady: async () => {},
				signOut: async () => {},
				invalidateContent: async () => {},
				deleteStoragePrefix: (prefix) => w.client.storage.deletePrefix(prefix),
				cascadeDelete,
				eraseAccountConfig: async () => {},
			},
		});
	await mark(w);
	await deliver({ type: "AccountDataPurge", accountId, accountConfigId });
	for (const { body } of queue.sent) await deliver(body as AccountPurgeEvent);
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
	return [...(await held())].filter(
		(one) => !before.has(one) && !isShared(one),
	);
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
	["is removed and cleaned up", removeAndCleanUp],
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
	it("gets no more mail of that batch", async () => {
		const w = await store.world();
		const { mailboxId } = await inboxWith(w, 30);
		let saves = 0;

		const late = await storedAfter(
			w,
			() => removeAndCleanUp(w),
			{ type: "SYNC_MESSAGES", mailboxId },
			(halfway) => {
				const { message } = w.client;
				const slowed: typeof message = Object.create(message);
				slowed.saveSighted = async (write) => {
					saves += 1;
					if (saves === 5) await halfway();
					return message.saveSighted(write);
				};
				return { client: { ...w.client, message: slowed } };
			},
		);

		assert.ok(saves > 5);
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
