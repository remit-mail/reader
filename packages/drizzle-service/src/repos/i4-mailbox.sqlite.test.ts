import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MailboxCursorState, MailboxSyncStatus } from "@remit/domain-enums";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import { accountConfigTable, accountTable, mailboxTable } from "../schema.js";
import { openMemorySqlite } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { failedWith } from "../test-error.js";
import {
	applyMigrationSet,
	shippedTableDdl,
} from "../test-shipped-sqlite-schema.js";
import { savedAccount, sharedDatabases } from "../test-sqlite.js";
import type { MailboxRepo } from "./i4-mailbox.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { mailboxCreated } from "./test-helpers.js";

function makeMailboxInput(accountId: string, fullPath = "INBOX") {
	return {
		accountId,
		namespaceType: "personal" as const,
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
		lastMessageSyncAt: Date.now(),
		statusRefused: false,
	};
}

describe("MailboxRepo (sqlite)", () => {
	let close: () => Promise<void>;
	let repo: MailboxRepo;
	let db: Db;

	before(async () => {
		const testDb = await createSqliteTestDb({
			mailbox: mailboxTable,
			account: accountTable,
			accountConfig: accountConfigTable,
		});
		db = testDb.db;
		close = testDb.close;
		repo = createSqliteRepositories(
			sharedDatabases(testDb),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		).mailbox;
	});

	after(async () => {
		await close();
	});

	test("stampCounted moves up only the asked folders that are done", async () => {
		const accountId = await savedAccount(db);
		const folder = async (
			fullPath: string,
			lastMessageSyncAt: number,
			initialSyncCompletedAt: number | undefined,
		) =>
			mailboxCreated(
				await repo.create({
					...makeMailboxInput(accountId, fullPath),
					lastMessageSyncAt,
					initialSyncCompletedAt,
				}),
			).mailboxId;
		const done = await folder("Done", 10, 20);
		const halfway = await folder("Halfway", 30, 20);
		const never = await folder("Never", 0, undefined);
		const later = await folder("Later", 60, 60);
		const notAsked = await folder("Not asked", 10, 20);

		await repo.stampCounted(accountId, [done, halfway, never, later], 50);

		const stamps = async (mailboxId: string) => {
			const row = await repo.get(accountId, mailboxId);
			return [row.lastMessageSyncAt, row.initialSyncCompletedAt];
		};
		assert.deepEqual(await stamps(done), [10, 50]);
		assert.deepEqual(await stamps(halfway), [30, 20]);
		assert.deepEqual(await stamps(never), [0, undefined]);
		assert.deepEqual(await stamps(later), [60, 60]);
		assert.deepEqual(await stamps(notAsked), [10, 20]);
	});

	test("stampCounted leaves a folder that waits for its delete the time of that delete", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1000 });
		const accountId = await savedAccount(db);
		const { mailboxId } = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId),
				lastMessageSyncAt: 10,
				initialSyncCompletedAt: 20,
			}),
		);
		t.mock.timers.tick(1000);
		await repo.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.deleting,
		});
		t.mock.timers.tick(1000);

		await repo.stampCounted(accountId, [mailboxId], 3000);

		const waiting = await repo.get(accountId, mailboxId);
		assert.equal(waiting.syncStatus, MailboxSyncStatus.deleting);
		assert.equal(waiting.initialSyncCompletedAt, 3000);
		assert.equal(waiting.updatedAt, 2000);
	});

	test("markCursorInvalid leaves a folder that waits for its delete the time of that delete", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1000 });
		const accountId = await savedAccount(db);
		const { mailboxId } = mailboxCreated(
			await repo.create(makeMailboxInput(accountId)),
		);
		t.mock.timers.tick(1000);
		await repo.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.deleting,
		});
		t.mock.timers.tick(1000);

		await repo.markCursorInvalid(accountId, mailboxId, 1);

		const waiting = await repo.get(accountId, mailboxId);
		assert.equal(waiting.cursorState, MailboxCursorState.cursor_invalid);
		assert.equal(waiting.updatedAt, 2000);
	});

	test("every later change of a folder has a later time, whatever the clock says", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1000 });
		const accountId = await savedAccount(db);
		const [parent, child] = await Promise.all(
			["Work", "Work/Clients"].map(async (path) =>
				mailboxCreated(await repo.create(makeMailboxInput(accountId, path))),
			),
		);
		t.mock.timers.setTime(5000);
		await repo.update(accountId, child.mailboxId, { messageCount: 1 });
		t.mock.timers.setTime(2000);
		const rename = async () => {
			const written = await repo.transitionSubtree(
				accountId,
				parent.mailboxId,
				{
					from: [MailboxSyncStatus.synced, MailboxSyncStatus.failed],
					to: MailboxSyncStatus.pending,
					newPath: "Projects",
				},
			);
			return (written ?? []).map(({ updatedAt }) => updatedAt);
		};
		const end = (mailboxId: string, recordedBy: number) =>
			repo.transition(accountId, mailboxId, {
				from: [MailboxSyncStatus.pending],
				recordedBy,
				to: MailboxSyncStatus.failed,
			});

		const first = await rename();
		assert.deepEqual(first, [5001, 5001]);
		t.mock.timers.setTime(9000);
		await repo.update(accountId, parent.mailboxId, { messageCount: 2 });
		assert.ok(await end(child.mailboxId, 5001));
		assert.ok(await end(parent.mailboxId, 5001));

		const [second] = await rename();
		assert.ok(second > 5001);
		assert.equal(await end(parent.mailboxId, 5001), null);
		assert.ok(await end(parent.mailboxId, second));
	});

	test("highestModseq round-trips a value above 2^53 without loss (reader#9)", async () => {
		const accountId = await savedAccount(db);
		const modseq = "18446744073709551615";

		const created = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId),
				highestModseq: modseq,
			}),
		);
		assert.equal(created.highestModseq, modseq);

		const fetched = await repo.get(accountId, created.mailboxId);
		assert.equal(fetched.highestModseq, modseq);
		assert.equal(BigInt(fetched.highestModseq) > 2n ** 53n, true);

		const updated = await repo.update(accountId, created.mailboxId, {
			highestModseq: "9007199254740993",
		});
		assert.equal(updated.highestModseq, "9007199254740993");
		const reread = await repo.get(accountId, created.mailboxId);
		assert.equal(reread.highestModseq, "9007199254740993");
	});

	test("a row written without a state reads back synced (D1)", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Discovered")),
		);
		assert.equal(created.syncStatus, MailboxSyncStatus.synced);
		const fetched = await repo.get(accountId, created.mailboxId);
		assert.equal(fetched.syncStatus, MailboxSyncStatus.synced);
	});

	test("pendingPath round-trips and clears", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Archive")),
		);
		assert.equal(created.pendingPath, undefined);

		const claimed = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.pending,
			set: { pendingPath: "Records" },
		});
		assert.equal(claimed?.pendingPath, "Records");
		assert.equal(
			(await repo.get(accountId, created.mailboxId)).pendingPath,
			"Records",
		);

		const settled = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.pending],
			to: MailboxSyncStatus.synced,
			set: { fullPath: "Records", pendingPath: null },
		});
		assert.equal(settled?.pendingPath, undefined);
		assert.equal(settled?.fullPath, "Records");
	});

	test("a second row at a path the account holds is refused as PathTaken", async () => {
		const accountId = await savedAccount(db);
		const first = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Notifications")),
		);

		const second = await repo.create(
			makeMailboxInput(accountId, "Notifications"),
		);

		assert.deepEqual(second, { outcome: "PathTaken" });
		assert.equal(
			(await repo.findByPath(accountId, "Notifications"))?.mailboxId,
			first.mailboxId,
		);
	});

	test("another account may hold the same path", async () => {
		const created = await repo.create(
			makeMailboxInput(await savedAccount(db), "Notifications"),
		);
		assert.equal(created.outcome, "Created");
	});

	test("a write that moves a row onto a path another row holds is rejected", async () => {
		const accountId = await savedAccount(db);
		mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "INBOX/Notifications")),
		);
		const recreated = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId, "Notifications"),
				syncStatus: MailboxSyncStatus.pending,
			}),
		);

		await assert.rejects(
			repo.transition(accountId, recreated.mailboxId, {
				from: [MailboxSyncStatus.pending],
				wherePendingPath: null,
				to: MailboxSyncStatus.synced,
				set: { fullPath: "INBOX/Notifications" },
			}),
			failedWith(
				/UNIQUE constraint failed: mailbox\.account_id, mailbox\.full_path/,
			),
		);
	});

	test("syncFailureReason is written on failed and cleared by any other state", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Locked")),
		);
		assert.equal(created.syncFailureReason, "");

		await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.deleting,
			set: { syncFailureReason: "ignored outside failed" },
		});
		assert.equal(
			(await repo.get(accountId, created.mailboxId)).syncFailureReason,
			"",
		);

		const failed = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.failed,
			set: { syncFailureReason: "Permission denied" },
		});
		assert.equal(failed?.syncFailureReason, "Permission denied");

		const dismissed = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.failed],
			to: MailboxSyncStatus.synced,
		});
		assert.equal(dismissed?.syncFailureReason, "");
	});
});

/**
 * The same repository against the shape a deployment actually runs: the
 * committed migrations applied in order, rather than the schema pushed from the
 * drizzle table objects.
 *
 * The two used to disagree — `highest_modseq` shipped as `integer` while the
 * table object said `text` (reader#73) — and SQLite hands a column with numeric
 * affinity back as a number whatever the declared type, so the repo returned a
 * number where its own type said string. Reading the committed files keeps this
 * honest as the migration set changes.
 */
describe("MailboxRepo (sqlite, shipped migrations)", () => {
	let close: () => Promise<void>;
	let repo: MailboxRepo;
	let db: Db;

	before(() => {
		const sqlite = openMemorySqlite();
		applyMigrationSet(sqlite, "app");
		applyMigrationSet(sqlite, "mail");
		db = sqlite.db;
		repo = createSqliteRepositories(
			sharedDatabases(sqlite),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		).mailbox;
		close = async () => {
			sqlite.close();
		};
	});

	after(async () => {
		await close();
	});

	test("declares highest_modseq as text", () => {
		assert.match(shippedTableDdl("mailbox"), /`highest_modseq` text NOT NULL/);
	});

	test("reads a plain-digit cursor back as a string", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId),
				highestModseq: "900",
			}),
		);

		assert.strictEqual(created.highestModseq, "900");

		const fetched = await repo.get(accountId, created.mailboxId);
		assert.strictEqual(fetched.highestModseq, "900");
	});

	test("keeps a resumable cursor intact", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId, "Archive"),
				highestModseq: "900:149",
			}),
		);

		const fetched = await repo.get(accountId, created.mailboxId);
		assert.strictEqual(fetched.highestModseq, "900:149");
	});

	test("a row inserted without a state reads back synced", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Notes")),
		);
		assert.equal(created.syncStatus, MailboxSyncStatus.synced);
	});

	test("pendingPath round-trips and clears on the shipped shape", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Receipts")),
		);

		const claimed = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.pending,
			set: { pendingPath: "Invoices" },
		});
		assert.equal(claimed?.pendingPath, "Invoices");

		const cleared = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.pending],
			to: MailboxSyncStatus.synced,
			set: { pendingPath: null },
		});
		assert.equal(cleared?.pendingPath, undefined);
	});

	test("syncFailureReason round-trips on the shipped shape", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Held")),
		);
		assert.equal(created.syncFailureReason, "");

		await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.deleting,
		});
		const failed = await repo.transition(accountId, created.mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.failed,
			set: { syncFailureReason: "Permission denied" },
		});
		assert.equal(failed?.syncFailureReason, "Permission denied");
	});

	test("round-trips a cursor above 2^53 with its exact digits", async () => {
		const accountId = await savedAccount(db);
		const modseq = "18446744073709551615";
		const created = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId, "Sent"),
				highestModseq: modseq,
			}),
		);

		assert.strictEqual(created.highestModseq, modseq);
		const fetched = await repo.get(accountId, created.mailboxId);
		assert.strictEqual(fetched.highestModseq, modseq);
	});
});
