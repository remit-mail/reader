import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MailboxCursorState, MailboxSyncStatus } from "@remit/domain-enums";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import { accountConfigTable, accountTable, mailboxTable } from "../schema.js";
import { openMemorySqlite } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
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

	test("savePosition goes on after a folder check that found nothing new", async () => {
		const accountId = await savedAccount(db);
		const seen = mailboxCreated(
			await repo.create({
				...makeMailboxInput(accountId),
				lastMessageSyncAt: 10,
			}),
		);
		await repo.stampUnchanged(seen, 20);
		assert.equal(await repo.savePosition(seen, { lastSyncUid: 3 }), true);
	});

	for (const [from, position] of [
		["NewestDown", { lastSyncUid: 41, highestModseq: "0" }],
		["News", { lastSyncUid: 7, highestModseq: "99" }],
	] as const) {
		test(`readAgain from ${from} stands, whatever a running round saves`, async () => {
			const accountId = await savedAccount(db);
			const seen = mailboxCreated(
				await repo.create({
					...makeMailboxInput(accountId),
					uidNext: 41,
					lastSyncUid: 7,
					highWaterMarkUid: 40,
					highestModseq: "99",
					lastMessageSyncAt: 10,
				}),
			);
			const neverRead = mailboxCreated(
				await repo.create(makeMailboxInput(accountId, "Never read")),
			);

			await repo.readAgain(accountId, from);
			assert.equal(
				await repo.savePosition(seen, { lastSyncUid: 3, uidNext: 41 }),
				false,
			);

			const { uidNext, lastSyncUid, highWaterMarkUid, highestModseq } =
				await repo.get(accountId, seen.mailboxId);
			assert.deepEqual(
				{ uidNext, lastSyncUid, highWaterMarkUid, highestModseq },
				{ uidNext: 1, highWaterMarkUid: 40, ...position },
			);
			const fresh = await repo.get(accountId, neverRead.mailboxId);
			assert.equal(fresh.lastSyncUid, 0);
			assert.equal(await repo.savePosition(fresh, { lastSyncUid: 5 }), true);
			assert.equal(
				(await repo.get(accountId, neverRead.mailboxId)).lastSyncUid,
				5,
			);
		});
	}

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

	test("a row written without a state reads back synced", async () => {
		const accountId = await savedAccount(db);
		const created = mailboxCreated(
			await repo.create(makeMailboxInput(accountId, "Discovered")),
		);
		assert.equal(created.syncStatus, MailboxSyncStatus.synced);
		const fetched = await repo.get(accountId, created.mailboxId);
		assert.equal(fetched.syncStatus, MailboxSyncStatus.synced);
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
		});
		assert.equal(cleared?.pendingPath, undefined);
	});

	test("settleAt moves a folder with the folders in it, unless another one has the path", async () => {
		const accountId = await savedAccount(db);
		const add = async (path: string) =>
			mailboxCreated(await repo.create(makeMailboxInput(accountId, path)));
		const work = await add("Wérk");
		const paths = async () =>
			(await repo.listAllByAccount(accountId)).map((row) => row.fullPath);
		for (const path of ["Wérk/Clients", "Wérk/Clients/Old", "Wérk 2"]) {
			await add(path);
		}
		await repo.transition(accountId, work.mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.pending,
			set: { pendingPath: "Projects" },
		});

		assert.equal(await repo.settleAt(work, "Projects"), true);

		const moved = ["Projects", "Projects/Clients", "Projects/Clients/Old"];
		assert.deepEqual((await paths()).sort(), [...moved, "Wérk 2"].sort());
		const settled = await repo.get(accountId, work.mailboxId);
		assert.equal(settled.syncStatus, MailboxSyncStatus.synced);
		assert.equal(settled.pendingPath, undefined);

		assert.equal(await repo.settleAt(work, "Projects"), false);
		assert.deepEqual((await paths()).sort(), [...moved, "Wérk 2"].sort());

		await add("Archive/2025");
		assert.equal(await repo.settleAt(settled, "Archive"), false);
		assert.equal(await repo.settleAt(settled, "Wérk 2"), false);
		assert.ok((await paths()).includes("Projects/Clients/Old"));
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
