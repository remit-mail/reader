import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import {
	assertPlanSearches,
	queryPlan,
	selectsIssuedDuring,
	statementsIssuedDuring,
} from "../test-query-plan.js";
import { createShippedSqliteDb, sharedDatabases } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";

describe("message lookups without sqlite_stat1", () => {
	const { db, sqlite, immediate, close } = createShippedSqliteDb();
	after(close);
	const repos = createSqliteRepositories(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);

	test("listSenderJunk searches the Junk folder and probes each sender by message", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listSenderJunk("junk", "news@example.com", 25),
			),
		);
		const accesses = (table: string) =>
			plan.filter(
				(detail) =>
					/^(SCAN|SEARCH) /.test(detail) && detail.split(" ")[1] === table,
			);

		assertPlanSearches(accesses("message"), "message_by_mailbox_id");
		assert.deepEqual(accesses("envelope_address"), [
			"SEARCH envelope_address EXISTS USING INDEX envelope_address_by_message_id (message_id=?)",
		]);
	});

	test("a delete searches the invitations and labels of its own mail", async () => {
		const deletes = (
			await statementsIssuedDuring(async () => {
				await repos.message.deleteMany(["message"], "Gone");
				await repos.message.deleteIfPlacement(
					"message",
					{ uid: 1 },
					"MayReturn",
				);
			})
		).filter((source) =>
			/^delete from "(calendar_suggestion|message_label)"/.test(source),
		);
		assert.equal(deletes.length, 3);

		for (const source of deletes) {
			const accesses = queryPlan(sqlite, [source]).filter((detail) =>
				/^(SCAN|SEARCH) (calendar_suggestion|message_label|thread_message)\b/.test(
					detail,
				),
			);
			assert.ok(accesses.length > 0);
			for (const access of accesses) {
				assert.match(
					access,
					/^SEARCH .*_by_message(_id)? \((account_config_id=\? AND )?message_id=\?/,
				);
			}
		}
	});

	test("a delete finds the files of its mail without reading other mail", async () => {
		const plan = queryPlan(
			sqlite,
			(
				await selectsIssuedDuring(() =>
					repos.message.deleteMany(["message"], "Gone"),
				)
			).filter((source) => source.includes('"body_storage_key"')),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) (?!json_each)/.test(detail)),
			[
				"SEARCH message USING INDEX sqlite_autoindex_message_1 (message_id=?)",
				"SEARCH thread_message USING COVERING INDEX thread_message_by_message_id (message_id=?) LEFT-JOIN",
				"SEARCH mailbox USING INDEX sqlite_autoindex_mailbox_1 (mailbox_id=?) LEFT-JOIN",
			],
		);
	});

	test("listStructureRefetchMailboxIds walks the repair queue, not the messages", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.envelope.listStructureRefetchMailboxIds(),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^SCAN message\b/.test(detail)),
			[],
		);
	});

	test("listQueuedStructureRefetches walks the repair queue, not the folder", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.envelope.listQueuedStructureRefetches("folder", 50),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) message\b/.test(detail)),
			["SEARCH message USING INDEX sqlite_autoindex_message_1 (message_id=?)"],
		);
	});

	test("listStrandedPlacements reads only the rows with a placement pending", async () => {
		const mailboxIds = Array.from({ length: 25 }, (_, i) => `folder-${i}`);
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listStrandedPlacements(mailboxIds, 1),
			),
		);

		assertPlanSearches(
			plan.filter((detail) => /^(SCAN|SEARCH) message\b/.test(detail)),
			"message_by_pending_placement",
		);
	});

	test("listWaitingCopies reads only the rows without a UID", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listWaitingCopies("account"),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) message\b/.test(detail)),
			[
				"SEARCH message USING INDEX message_by_mailbox_id (mailbox_id=? AND uid=?)",
			],
		);
	});

	for (const [name, read] of [
		["listByUids", () => repos.message.listByUids("folder", [1, 2, 3])],
		["listUids", () => repos.message.listUids("folder", 0, 10)],
		[
			"listActivePlacements",
			() => repos.message.listActivePlacements("folder", [1, 2, 3]),
		],
	] as const) {
		test(`${name} searches the folder by UID`, async () => {
			const plan = queryPlan(sqlite, await selectsIssuedDuring(read));

			assertPlanSearches(
				plan.filter((detail) => /^(SCAN|SEARCH) message\b/.test(detail)),
				"message_by_mailbox_id",
			);
		});
	}

	test("the first of all listActivePlacements of a folder needs no sorting", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listActivePlacements("folder", "Any", {
					limit: 1,
				}),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) |TEMP B-TREE/.test(detail)),
			["SEARCH message USING INDEX message_by_mailbox_id (mailbox_id=?)"],
		);
	});

	test("a page of listActivePlacements starts at its first row and needs no sorting", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listActivePlacements("folder", [0], {
					after: "message",
					limit: 10,
				}),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^SEARCH |TEMP B-TREE/.test(detail)),
			[
				"SEARCH message USING INDEX message_by_mailbox_id (mailbox_id=? AND uid=? AND rowid>?)",
				"SEARCH message USING COVERING INDEX sqlite_autoindex_message_1 (message_id=?)",
			],
		);
	});

	test("listRowsToRebuild reads the folder's rows and the pending ones, never all mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listRowsToRebuild("folder"),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) message /.test(detail)),
			[
				"SEARCH message USING INDEX message_by_mailbox_id (mailbox_id=? AND uid=? AND rowid>?)",
				"SEARCH message USING INDEX message_by_mailbox_id (mailbox_id=? AND uid>?)",
				"SCAN message USING INDEX message_by_pending_placement",
				"SEARCH message USING INTEGER PRIMARY KEY (rowid=?)",
			],
		);
	});

	test("listWithoutText looks only at mail without a text", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listWithoutText(
					{ accountConfigId: "config", accountId: "account" },
					{ lateAfterMs: 1, limit: 200 },
				),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) /.test(detail)),
			[
				"SEARCH message USING INDEX message_by_body_storage_key (body_storage_key=?)",
				"SEARCH mailbox USING INDEX sqlite_autoindex_mailbox_1 (mailbox_id=?)",
				"SEARCH quarantine USING INDEX quarantine_by_account_config_id (account_config_id=?)",
				"SEARCH sync_warning USING INDEX sync_warning_by_account_config_id (account_config_id=?)",
				"SEARCH warned USING INDEX message_by_mailbox_id (mailbox_id=? AND uid=?)",
			],
		);
		assert.deepEqual(
			plan.filter((detail) => /CORRELATED/.test(detail)),
			[],
		);
	});

	test("listAllInOrLeaving reads the folder's rows and the pending ones, never all mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listAllInOrLeaving("folder"),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^SCAN /.test(detail)),
			["SCAN message USING INDEX message_by_pending_placement"],
		);
	});

	test("hasPlacementOnTheWay reads only the pending rows, however big the folder is", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.hasPlacementOnTheWay("folder"),
			),
		);

		assert.deepEqual(plan, [
			"SCAN message USING INDEX message_by_pending_placement",
		]);
	});

	test("listByAccounts goes on from its token, and sorts nothing", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() => repos.message.listByAccounts(["a"])),
		);

		assert.ok(
			plan.includes("SEARCH message USING INTEGER PRIMARY KEY (rowid>?)"),
			plan.join(" | "),
		);
		assert.deepEqual(
			plan.filter((detail) => /TEMP B-TREE/.test(detail)),
			[],
		);
	});

	test("listIdentityCandidates searches by date and by id, and never walks the mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listIdentityCandidates(
					"config",
					"account",
					[1, 2, 3],
					["a", "b"],
				),
			),
		);

		assert.deepEqual(
			plan.filter((detail) =>
				/^(SCAN|SEARCH) (thread_message|message|envelope|mailbox)\b/.test(
					detail,
				),
			),
			[
				"SEARCH thread_message USING INDEX thread_message_by_date (account_config_id=? AND sent_date=?)",
				"SEARCH message USING COVERING INDEX sqlite_autoindex_message_1 (message_id=?)",
				"SEARCH message USING INDEX sqlite_autoindex_message_1 (message_id=?)",
				"SEARCH mailbox USING INDEX sqlite_autoindex_mailbox_1 (mailbox_id=?) LEFT-JOIN",
				"SEARCH thread_message USING INDEX thread_message_by_message_id (message_id=?) LEFT-JOIN",
				"SEARCH envelope USING INDEX envelope_by_message_id (message_id=?) LEFT-JOIN",
			],
		);
	});
});
