import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import {
	assertPlanSearches,
	queryPlan,
	selectsIssuedDuring,
} from "../test-query-plan.js";
import { createShippedSqliteDb, sharedDatabases } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";

describe("thread-message lookups without sqlite_stat1", () => {
	const { db, sqlite, immediate, close } = createShippedSqliteDb();
	after(close);
	const repos = createSqliteRepositories(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const repo = repos.threadMessage;

	const planDuring = async (run: () => Promise<unknown>): Promise<string[]> =>
		queryPlan(sqlite, await selectsIssuedDuring(run));

	test("findByMessageId searches thread_message_by_message_id", async () => {
		assertPlanSearches(
			await planDuring(() => repo.findByMessageId("acct", "msg")),
			"thread_message_by_message_id",
		);
	});

	test("findAllByMessageId searches thread_message_by_message_id", async () => {
		assertPlanSearches(
			await planDuring(() => repo.findAllByMessageId("acct", "msg")),
			"thread_message_by_message_id",
		);
	});

	test("message syncSearch reads listings through thread_message_by_message_id without the tenant", async () => {
		assertPlanSearches(
			(
				await planDuring(() => repos.message.syncSearch(["msg-1", "msg-2"]))
			).filter((detail) => !detail.includes("json_each")),
			"thread_message_by_message_id",
		);
	});

	test("rekeyThread reads the thread through thread_message_by_thread_id", async () => {
		assertPlanSearches(
			await planDuring(() => repo.rekeyThread("acct", "from", "to")),
			"thread_message_by_thread_id",
		);
	});

	test("countByThread searches thread_message_by_thread_id", async () => {
		assertPlanSearches(
			await planDuring(() => repo.countByThread("acct", "thread")),
			"thread_message_by_thread_id",
		);
	});

	test("searchByMailboxWindow under senderTrust and dkimMismatch probes address and message by index", async () => {
		const plan = await planDuring(() =>
			repo.searchByMailboxWindow(
				"acct",
				"junk",
				{ senderTrust: ["vip", "wellknown"], dkimMismatch: false },
				{ excludeDeleted: true, limit: 500 },
			),
		);
		const accesses = (table: string) =>
			plan.filter((detail) => detail.startsWith(`SEARCH ${table} `));

		assertPlanSearches(
			accesses("thread_message"),
			"thread_message_by_mailbox_id",
		);
		assertPlanSearches(accesses("address"), "address_by_normalized_email");
		assert.deepEqual(accesses("message"), [
			"SEARCH message EXISTS USING INDEX sqlite_autoindex_message_1 (message_id=?)",
		]);
		assert.ok(
			!plan.some((detail) =>
				/^SCAN (thread_message|address|message)\b/.test(detail),
			),
			`a filtered search fell back to a scan: ${plan.join(" | ")}`,
		);
	});

	const FOLDERS = new Set(Array.from({ length: 22 }, (_, i) => `folder-${i}`));
	const LABEL = { labelId: "label", folderMailboxIds: ["folder-0"] };
	const CURSOR = Buffer.from('{"s":1,"id":"tm"}').toString("base64");

	const mailSearches = (plan: string[]): string[] =>
		plan.filter((detail) =>
			/^(SCAN|SEARCH) (thread_message|message_label) /.test(detail),
		);

	const LABEL_ROWS = [
		"SEARCH message_label USING INDEX message_label_by_label_id (account_config_id=? AND label_id=?)",
		"SEARCH thread_message USING INDEX thread_message_by_message_id (message_id=?)",
	];

	test("a label's unread count reads the label's rows and its folders' unread rows", async () => {
		const plan = await planDuring(() =>
			repo.countThreadsInScope(
				"acct",
				{ label: LABEL, unread: true },
				{ mailboxIds: FOLDERS, excludeDeleted: true },
			),
		);
		assert.deepEqual(mailSearches(plan), [
			...LABEL_ROWS,
			"SEARCH thread_message USING COVERING INDEX thread_message_unread_by_mailbox (account_config_id=? AND mailbox_id=?)",
		]);
	});

	test("the unified inbox's unread count reads no mail row and the muted senders once", async () => {
		const plan = await planDuring(() =>
			repo.countThreadsInScope(
				"acct",
				{ muted: false, unread: true },
				{ mailboxIds: new Set(["inbox-1", "inbox-2"]), excludeDeleted: true },
			),
		);
		assert.deepEqual(mailSearches(plan), [
			"SEARCH thread_message USING COVERING INDEX thread_message_unread_by_mailbox (account_config_id=? AND mailbox_id=?)",
		]);
		assert.ok(
			!plan.some((detail) => detail.startsWith("CORRELATED")),
			`the muted senders were read per message: ${plan.join(" | ")}`,
		);
	});

	test("a label's unread count looks up the senders of its own mail", async () => {
		const plan = await planDuring(() =>
			repo.countThreadsInScope(
				"acct",
				{ muted: false, unread: true, label: LABEL },
				{ mailboxIds: FOLDERS, excludeDeleted: true },
			),
		);
		assert.ok(
			plan.some((detail) => detail.startsWith("CORRELATED")),
			`every address was read: ${plan.join(" | ")}`,
		);
	});

	test("the unread filter still reads an inbox by date", async () => {
		const plan = await planDuring(() =>
			repo.listByDate("acct", {
				search: { muted: false, unread: true },
				inboxMailboxIds: new Set(["inbox-1"]),
				excludeDeleted: true,
				limit: 50,
			}),
		);
		assert.deepEqual(mailSearches(plan), [
			"SEARCH thread_message USING INDEX thread_message_by_mailbox_and_read_status (account_config_id=? AND mailbox_id=? AND is_read=?)",
		]);
	});

	for (const [page, continuationToken, bounds] of [
		["first", undefined, ""],
		["next", CURSOR, " AND sent_date<?"],
	] as const) {
		test(`a label's ${page} page reads its folder by date and the label's rows`, async () => {
			const plan = await planDuring(() =>
				repo.listByDate("acct", {
					search: { label: LABEL },
					inboxMailboxIds: FOLDERS,
					excludeDeleted: true,
					limit: 50,
					continuationToken,
				}),
			);
			assert.deepEqual(mailSearches(plan), [
				`SEARCH thread_message USING INDEX thread_message_by_mailbox_id (account_config_id=? AND mailbox_id=?${bounds})`,
				...LABEL_ROWS,
			]);
		});
	}

	test("the inbox list over two accounts reads each inbox by date", async () => {
		const plan = await planDuring(() =>
			repo.listByDate("acct", {
				search: { muted: false },
				inboxMailboxIds: new Set(["inbox-1", "inbox-2"]),
				excludeDeleted: true,
				limit: 50,
			}),
		);
		const inbox =
			"SEARCH thread_message USING INDEX thread_message_by_mailbox_id (account_config_id=? AND mailbox_id=?)";
		assert.deepEqual(mailSearches(plan), [inbox, inbox]);
	});

	test("a search count without muted senders reads the folders it covers", async () => {
		const plan = await planDuring(() =>
			repo.countThreadsInScope(
				"acct",
				{ muted: false },
				{ mailboxIds: FOLDERS, excludeDeleted: true },
			),
		);
		assert.deepEqual(mailSearches(plan), [
			"SEARCH thread_message USING INDEX tm_by_mailbox_category_date (account_config_id=? AND mailbox_id=?)",
		]);
	});

	for (const order of ["asc", "desc"] as const) {
		test(`listByThread ${order} searches thread_message_by_thread_id`, async () => {
			assertPlanSearches(
				await planDuring(() =>
					repo.listByThread("thread", "acct", {
						order,
						excludeDeleted: true,
					}),
				),
				"thread_message_by_thread_id",
			);
		});
	}
});
