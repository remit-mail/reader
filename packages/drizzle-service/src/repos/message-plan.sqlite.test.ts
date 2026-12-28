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
import {
	createShippedSqliteDb,
	savedAccount,
	sharedDatabases,
} from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { mailboxCreated } from "./test-helpers.js";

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
				await repos.message.deleteErased(
					"folder",
					[{ messageId: "message", uid: 1 }],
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

	for (const [name, read] of [
		["listByUids", () => repos.message.listByUids("folder", [1, 2, 3])],
		["listUids", () => repos.message.listUids("folder", 0, 10)],
		[
			"listActivePlacements",
			() => repos.message.listActivePlacements("folder", [1, 2, 3], 10),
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

	for (const [name, index, read] of [
		[
			"listUnreadUids",
			"thread_message_by_mailbox_and_read_status (account_config_id=? AND mailbox_id=? AND is_read=?)",
			() => repos.message.listUnreadUids("config", "folder"),
		],
		[
			"listStarredPlaces",
			"thread_message_by_starred (account_config_id=? AND has_stars=?)",
			() => repos.message.listStarredPlaces("config"),
		],
		[
			"listStarredPlaces of one folder",
			"thread_message_by_starred (account_config_id=? AND has_stars=?)",
			() => repos.message.listStarredPlaces("config", "folder"),
		],
	] as const) {
		test(`${name} reads the marked mail alone`, async () => {
			assert.deepEqual(queryPlan(sqlite, await selectsIssuedDuring(read)), [
				`SEARCH thread_message USING INDEX ${index}`,
				"SEARCH message USING INDEX sqlite_autoindex_message_1 (message_id=?)",
			]);
		});
	}

	test("listShownMarks searches the folder by UID and probes the list by mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listShownMarks("folder", [1, 2, 3]),
			),
		);

		assertPlanSearches(
			plan.filter((detail) => /^(SCAN|SEARCH) message\b/.test(detail)),
			"message_by_mailbox_id",
		);
		assertPlanSearches(
			plan.filter((detail) => /^(SCAN|SEARCH) thread_message\b/.test(detail)),
			"thread_message_by_message_id",
		);
	});

	test("listActivePlacements of rows without a UID needs no sorting", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listActivePlacements("folder", [0], 10),
			),
		);

		assert.ok(!plan.some((detail) => /TEMP B-TREE/.test(detail)), String(plan));
	});

	test("listRowsToRebuild reads the folder's rows, never all mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.listRowsToRebuild("folder"),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) message /.test(detail)),
			[
				"SEARCH message USING COVERING INDEX message_by_mailbox_id (mailbox_id=? AND uid=? AND rowid>?)",
				"SEARCH message USING COVERING INDEX message_by_mailbox_id (mailbox_id=? AND uid>?)",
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
					{ lateAfterMs: 1, ownJobLostAfterMs: 1, limit: 200 },
				),
			),
		);

		assert.deepEqual(
			plan.filter((detail) => /^(SCAN|SEARCH) /.test(detail)),
			[
				"SEARCH message USING INDEX message_by_body_storage_key (body_storage_key=?)",
				"SEARCH mailbox USING INDEX sqlite_autoindex_mailbox_1 (mailbox_id=?)",
				"SEARCH quarantine USING INDEX quarantine_by_account_config_id (account_config_id=?)",
				"SEARCH sync_warning USING INDEX sync_warning_by_account_config_id (account_config_id=? AND created_at>?)",
			],
		);
		assert.deepEqual(
			plan.filter((detail) => /CORRELATED/.test(detail)),
			[],
		);
	});

	test("hasPlacementOnTheWay reads only the pending rows, however big the folder is", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.hasPlacementOnTheWay("folder"),
			),
		);

		assert.deepEqual(
			[...new Set(plan)],
			[
				"SCAN message USING INDEX message_by_pending_placement",
				"SEARCH thread_message EXISTS USING INDEX thread_message_by_message_id (message_id=?)",
			],
		);
	});

	test("the places of a mail and of a folder's mail read no other mail", async () => {
		for (const act of [
			() => repos.message.placesOf(["message"]),
			() => repos.message.placesIn("config", "folder"),
			() => repos.message.listHidden("folder"),
		]) {
			const plan = queryPlan(sqlite, await selectsIssuedDuring(act));
			assert.deepEqual(
				plan.filter(
					(detail) =>
						/^SCAN (thread_)?message/.test(detail) &&
						!detail.endsWith("message_by_pending_placement"),
				),
				[],
			);
		}
	});

	test("letGo finds its mail by folder and date, and asks again by mail", async () => {
		const { mailboxId } = mailboxCreated(
			await repos.mailbox.create({
				accountId: await savedAccount(db, "account"),
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath: "Limited",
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
		await repos.message.create({
			messageId: "older",
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 1,
			internalDate: 1,
		});
		const issued = await statementsIssuedDuring(async () => {
			await repos.message.hasMailToLetGo(mailboxId, 10);
			await repos.message.letGo(mailboxId, 100, Date.now(), 10);
		});
		const accesses = queryPlan(sqlite, issued).filter((detail) =>
			/^(SCAN|SEARCH) (?!json_each)/.test(detail),
		);

		const byDate = accesses.filter((detail) =>
			detail.includes("message_by_mailbox_internal_date"),
		);
		assert.equal(byDate.length, 2, byDate.join(" | "));
		assert.deepEqual(
			accesses.filter((detail) => detail.startsWith("SCAN")),
			[],
		);
	});

	test("listNeverReadWithMail walks the folders of the account and not their mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.mailbox.listNeverReadWithMail("account"),
			),
		);
		const accesses = plan.filter((detail) => /^(SCAN|SEARCH) /.test(detail));

		assert.equal(accesses.length, 2, plan.join(" | "));
		assert.match(accesses[0] ?? "", /^SEARCH mailbox USING .*account_id=\?/);
		assert.match(accesses[1] ?? "", /^SEARCH message .*mailbox_id=\?/);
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

	test("idsWithTraces searches by mail", async () => {
		const plan = queryPlan(
			sqlite,
			await selectsIssuedDuring(() =>
				repos.message.idsWithTraces("config", ["a", "b"]),
			),
		);

		assert.deepEqual(
			plan.filter((detail) =>
				/^(SCAN|SEARCH) (message_label|calendar)/.test(detail),
			),
			[
				"SEARCH message_label USING COVERING INDEX message_label_by_message_id (message_id=?)",
				"SEARCH calendar_suggestion USING COVERING INDEX calendar_suggestion_by_message (account_config_id=? AND message_id=?)",
			],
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
