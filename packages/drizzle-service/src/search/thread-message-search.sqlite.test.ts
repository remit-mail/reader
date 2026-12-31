import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { CreateThreadMessageInput } from "@remit/data-ports";
import { eq, sql } from "drizzle-orm";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import {
	attachMail,
	openSqliteDatabases,
	syncStore,
	syncStores,
} from "../databases.js";
import { messageObjectsInMemory } from "../repos/message-objects.js";

import { messageSearchTextTable } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { openSqlite } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { applyMigrationSet } from "../test-shipped-sqlite-schema.js";
import {
	applyShippedMigrations,
	createShippedSqliteFiles,
	savingMail,
} from "../test-sqlite.js";
import {
	SearchIndex,
	threadMessageSearchTable,
} from "./thread-message-search.js";

// The search index lives in its own database (#1420): a thread message written
// to the mail database is findable once the search write that follows it has
// run, and a search never reads the mail database's text to find it.

const ACCOUNT = "acct-search";
const MAILBOX = "mbx-search";

const input = (
	overrides: Partial<CreateThreadMessageInput>,
): CreateThreadMessageInput => ({
	accountConfigId: ACCOUNT,
	threadId: `t-${Math.random().toString(36).slice(2)}`,
	messageId: `m-${Math.random().toString(36).slice(2)}`,
	mailboxId: MAILBOX,
	referenceOrder: 0,
	internalDate: 0,
	sentDate: 0,
	isRead: false,
	isDeleted: false,
	hasAttachment: false,
	hasStars: false,
	...overrides,
});

describe("the thread-message search index in its own database", () => {
	const directory = mkdtempSync(join(tmpdir(), "search-index-"));
	const paths = {
		mail: join(directory, "mail.db"),
		search: join(directory, "search.db"),
	};
	const open = (set: "mail" | "search") => {
		const handle = openSqlite({ filename: paths[set], mode: "create" });
		applyMigrationSet(handle, set);
		return handle;
	};
	const mail = open("mail");
	const search = open("search");
	attachMail(search, paths);
	const index = new SearchIndex(
		mail.db,
		syncStore(search.db, NODE_SQLITE_LIMITS, search.immediate),
	);
	const repo = createSqliteRepositories(
		{
			app: mail.db,
			mail: mail.db,
			search: search.db,
			transactions: {
				app: mail.immediate,
				mail: mail.immediate,
				search: search.immediate,
			},
		},
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	).threadMessage;
	savingMail(mail.db, repo);

	const found = async (query: string): Promise<string[]> =>
		(await repo.searchByMailboxWindow(ACCOUNT, MAILBOX, { query })).items.map(
			(item) => item.threadMessageId,
		);

	const documents = (): number =>
		(
			search.sqlite
				.prepare("SELECT count(*) AS n FROM thread_message_fts")
				.get() as { n: number }
		).n;

	before(() => {
		assert.equal(
			(
				mail.sqlite
					.prepare(
						"SELECT count(*) AS n FROM sqlite_master WHERE name = 'thread_message_fts'",
					)
					.get() as { n: number }
			).n,
			0,
			"the mail database carries no search table",
		);
	});

	after(() => {
		mail.close();
		search.close();
		rmSync(directory, { recursive: true });
	});

	test("finds a message by subject, sender and body once it is written", async () => {
		const message = input({
			subject: "Quarterly invoice",
			fromName: "Ada Lovelace",
			fromEmail: "ada@example.test",
		});
		await mail.db.insert(messageSearchTextTable).values({
			messageId: message.messageId,
			text: "the analytical engine",
			createdAt: 0,
			updatedAt: 0,
		});
		const created = await repo.create(message);

		assert.deepEqual(await found("invoice"), [created.threadMessageId]);
		assert.deepEqual(await found("lovelace"), [created.threadMessageId]);
		assert.deepEqual(await found("analytical"), [created.threadMessageId]);
		assert.deepEqual(await found("nowhere"), []);
	});

	test("matches words by prefix, folding case and diacritics", async () => {
		const created = await repo.create(
			input({
				subject: "Crème brûlée recipe",
				fromName: "Matthijs van Henten",
			}),
		);

		assert.deepEqual(await found("matt"), [created.threadMessageId]);
		assert.deepEqual(await found("CREME brul"), [created.threadMessageId]);
		assert.deepEqual(await found("thijs"), []);
	});

	test("follows a rewritten subject and drops the old one", async () => {
		const created = await repo.create(input({ subject: "Draft agenda" }));
		await repo.update(ACCOUNT, created.threadMessageId, {
			subject: "Final minutes",
		});

		assert.deepEqual(await found("agenda"), []);
		assert.deepEqual(await found("minutes"), [created.threadMessageId]);
	});

	test("forgets a deleted message", async () => {
		const created = await repo.create(input({ subject: "Ephemeral notice" }));
		const before = documents();
		await repo.delete(ACCOUNT, created.threadMessageId);

		assert.deepEqual(await found("ephemeral"), []);
		assert.equal(documents(), before - 1);
	});

	test("rebuilds every document from the mail database", async () => {
		const created = await repo.create(input({ subject: "Rebuilt receipt" }));
		await search.db.delete(threadMessageSearchTable);
		assert.equal(await index.needsRebuild(), true);
		assert.deepEqual(await found("receipt"), []);

		await index.rebuild();

		assert.equal(await index.needsRebuild(), false);
		assert.deepEqual(await found("receipt"), [created.threadMessageId]);
	});

	test("rebuilds while a live writer indexes a message the rebuild has yet to reach", async () => {
		const created = await repo.create(input({ subject: "Raced reminder" }));
		const store = syncStore(search.db, NODE_SQLITE_LIMITS, search.immediate);
		let raced = false;
		const migrator = new SearchIndex(mail.db, {
			...store,
			batch: async (items) => {
				if (!raced) {
					raced = true;
					await index.sync([created.threadMessageId]);
				}
				return store.batch(items);
			},
		});

		await migrator.rebuild();
		await migrator.rebuild();

		assert.equal(raced, true);
		assert.equal(await index.needsRebuild(), false);
		assert.deepEqual(await found("reminder"), [created.threadMessageId]);
	});

	test("matches the body text past the snippet, through a rewrite and a rebuild", async () => {
		const created = await repo.create(
			input({ subject: "Long letter", snippet: "Dear reader, a preview" }),
		);
		const text = `Dear reader, a preview ${"filler words ".repeat(200)}zygomorphic`;
		await mail.db.insert(messageSearchTextTable).values({
			messageId: created.messageId,
			text,
			createdAt: 0,
			updatedAt: 0,
		});
		await index.sync([created.threadMessageId]);
		assert.deepEqual(await found("zygomorphic"), [created.threadMessageId]);

		await repo.update(ACCOUNT, created.threadMessageId, {
			subject: "Longer letter",
		});
		assert.deepEqual(await found("zygomorphic"), [created.threadMessageId]);

		await index.rebuild();
		assert.deepEqual(await found("zygomorphic"), [created.threadMessageId]);
	});

	const createAt = async (subject: string, dates: readonly number[]) => {
		const created: string[] = [];
		for (const sentDate of dates) {
			const message = await repo.create(input({ subject, sentDate }));
			created.push(message.threadMessageId);
		}
		return created;
	};

	for (const order of ["asc", "desc"] as const) {
		test(`pages ${order} through one second by date and id while its mail is written`, async () => {
			const subject = `steady${order}`;
			const early = await createAt(subject, Array(4).fill(5000));
			const late = await createAt(subject, Array(4).fill(5900));
			const pages: string[][] = [];
			let continuationToken: string | undefined;
			do {
				const page = await repo.searchByDate(
					ACCOUNT,
					{ query: subject },
					{ limit: 3, order, continuationToken },
				);
				pages.push(page.items.map((item) => item.threadMessageId));
				continuationToken = page.continuationToken;
				await index.sync([...early, ...late].reverse());
				await index.rebuild();
			} while (continuationToken);

			const seconds = [early.sort(), late.sort()];
			assert.deepEqual(
				pages.flat(),
				(order === "asc" ? seconds : seconds.reverse()).flat(),
			);
		});
	}

	test("keeps a rowid inside its second, and refuses a second that is full", async () => {
		const second = 1_700_000_000;
		const hold = (number: number) =>
			search.db.insert(threadMessageSearchTable).values({
				rowid: sql`cast(${second * 2 ** 20 + number} as integer)`,
				threadMessageId: `holder${number}`,
				accountConfigId: ACCOUNT,
				mailboxId: MAILBOX,
				sentDate: second * 1000,
				listId: "",
				subject: "",
				sender: "",
				body: "",
			});
		await hold(2 ** 20 - 1);
		const [wrapped] = await createAt("brimful", [second * 1000 + 999]);
		const { items } = await repo.searchByDate(ACCOUNT, {
			query: "brimful",
			sentAfter: second * 1000,
			sentBefore: (second + 1) * 1000,
		});
		assert.deepEqual(
			items.map((item) => item.threadMessageId),
			[wrapped],
		);

		await assert.rejects(createAt("overfull", [second * 1000]));
	});

	test("finds mail dated before 1970 and past the last rowid", async () => {
		const early = await repo.create(
			input({ subject: "Misdated mail", sentDate: -86_400_000 }),
		);
		const late = await repo.create(
			input({ subject: "Misdated mail", sentDate: 2 ** 43 }),
		);

		assert.deepEqual(await found("misdated"), [
			late.threadMessageId,
			early.threadMessageId,
		]);
	});

	test("keeps no words of a mail that went while they were written", async () => {
		const { threadMessageId } = await repo.create(
			input({ subject: "Fleeting mail" }),
		);
		const store = syncStore(search.db, NODE_SQLITE_LIMITS, search.immediate);
		const late = new SearchIndex(mail.db, {
			...store,
			batch: async (statements) => {
				await mail.db
					.delete(threadMessageTable)
					.where(eq(threadMessageTable.threadMessageId, threadMessageId));
				return store.batch(statements);
			},
		});
		const before = documents();

		await late.sync([threadMessageId]);

		assert.equal(documents(), before - 1);
	});
});

describe("the document of a mail that another process changes", () => {
	const layouts = {
		"in the mail's file": (directory: string) => {
			const filename = join(directory, "remit.db");
			const handle = openSqlite({ filename, mode: "create" });
			applyShippedMigrations(handle);
			handle.close();
			return { app: filename, mail: filename, search: filename };
		},
		"in its own file": createShippedSqliteFiles,
		"in a file that still has the mail of before": (directory: string) => {
			const paths = createShippedSqliteFiles(directory);
			const old = openSqlite({ filename: paths.search, mode: "open" });
			applyMigrationSet(old, "mail");
			old.close();
			return paths;
		},
	};

	for (const [layout, filesIn] of Object.entries(layouts)) {
		test(`has the new folder and text, and takes one call, ${layout}`, async () => {
			const directory = mkdtempSync(join(tmpdir(), "search-race-"));
			const paths = filesIn(directory);
			const own = await openSqliteDatabases(paths);
			const other = await openSqliteDatabases(paths);
			try {
				const { threadMessage } = createSqliteRepositories(
					own,
					NODE_SQLITE_LIMITS,
					messageObjectsInMemory(),
				);
				savingMail(own.mail, threadMessage);
				const { threadMessageId, messageId } = await threadMessage.create(
					input({ subject: "Wandering mail", sentDate: 1_700_000_000_999 }),
				);

				const { mail, search } = syncStores(own, NODE_SQLITE_LIMITS);
				let calls = 0;
				await new SearchIndex(mail.db, {
					...search,
					batch: async (statements) => {
						calls += 1;
						await other.mail
							.update(threadMessageTable)
							.set({ mailboxId: "elsewhere" })
							.where(eq(threadMessageTable.threadMessageId, threadMessageId));
						await other.mail.insert(messageSearchTextTable).values({
							messageId,
							text: "a late text",
							createdAt: 0,
							updatedAt: 0,
						});
						return search.batch(statements);
					},
				}).sync([threadMessageId]);

				assert.equal(calls, 1);
				assert.deepEqual(
					await own.search.select().from(threadMessageSearchTable),
					[
						{
							rowid: 1_700_000_000 * 2 ** 20,
							threadMessageId,
							accountConfigId: ACCOUNT,
							mailboxId: "elsewhere",
							sentDate: 1_700_000_000_999,
							listId: "",
							subject: "Wandering mail",
							sender: " ",
							body: "a late text",
						},
					],
				);
				assert.equal(
					await threadMessage.countThreadsInScope(
						ACCOUNT,
						{ query: "late" },
						{ mailboxIds: new Set(["elsewhere"]) },
					),
					1,
				);
			} finally {
				await own.close();
				await other.close();
				rmSync(directory, { recursive: true });
			}
		});
	}
});
