import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { SearchIndex } from "../search/thread-message-search.js";
import { openD1TestStore } from "../test-d1.js";
import { assertPlanSearches, selectsIssuedDuring } from "../test-query-plan.js";
import { DrizzleThreadMessageRepository } from "./thread-message.js";

const ACCOUNT = "account";
const FOLDERS = Array.from({ length: 401 }, (_, index) => `folder-${index}`);

describe("lists of mail over many folders on D1", () => {
	let d1: Awaited<ReturnType<typeof openD1TestStore>>;
	let repo: DrizzleThreadMessageRepository;

	// Each folder holds one starred, unread mail, newer than that of the folder before.
	before(async () => {
		d1 = await openD1TestStore("mail", "search");
		const index = new SearchIndex(d1.store.db, d1.store);
		repo = new DrizzleThreadMessageRepository(d1.store, index);
		await d1.store.db.run(sql`
			with recursive n(i) as (select 0 union all select i + 1 from n where i + 1 < ${FOLDERS.length})
			insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, subject, created_at, updated_at)
			select 'row-' || i, ${ACCOUNT}, 'thread-' || i, 'message-' || i, 'folder-' || i, 0, i * 1000, i * 1000, 0, 0, 'none', 1, 0, 'uncategorized', 'note', 0, 0 from n`);
		await index.rebuild();
	});

	after(() => d1.close());

	type Page = { continuationToken?: string; limit: number };

	// D1 binds 100 parameters in one statement: 98 folders fit until the other
	// values of the query join them, 400 never do.
	for (const size of [98, 400]) {
		const mailboxIds = new Set(FOLDERS.slice(0, size));
		const scope = { mailboxIds, excludeDeleted: true };

		const lists = {
			"the Starred list": (page: Page) =>
				repo.listByStarred(ACCOUNT, { ...scope, ...page }),
			"the combined inbox": (page: Page) =>
				repo.listByDate(ACCOUNT, {
					inboxMailboxIds: mailboxIds,
					excludeDeleted: true,
					...page,
				}),
			"a search without text": (page: Page) =>
				repo.searchByDate(ACCOUNT, { unread: true }, { ...scope, ...page }),
			"a search with text": (page: Page) =>
				repo.searchByDate(ACCOUNT, { query: "note" }, { ...scope, ...page }),
			"the mail a rule without terms covers": (page: Page) =>
				repo.listByFieldTerms(ACCOUNT, [], {
					mailboxIds: [...mailboxIds],
					excludeDeleted: true,
					...page,
				}),
		};

		for (const [name, list] of Object.entries(lists)) {
			test(`${name} opens and pages over ${size} folders`, async () => {
				const first = await list({ limit: 2 });
				const { continuationToken } = first;
				assert.ok(continuationToken);
				const second = await list({ limit: 2, continuationToken });
				assert.deepEqual(
					[...first.items, ...second.items].map((row) => row.mailboxId),
					[1, 2, 3, 4].map((back) => FOLDERS[size - back]),
				);
			});
		}

		for (const [name, search] of Object.entries({
			"starred mail": { starred: true },
			"unread mail": { muted: false, unread: true },
			"mail with a word": { query: "note" },
		})) {
			test(`the count of ${name} covers ${size} folders`, async () => {
				assert.equal(
					await repo.countThreadsInScope(ACCOUNT, search, scope),
					size,
				);
			});
		}
	}

	const assertSearches = async (
		run: () => Promise<unknown>,
		index: string,
	): Promise<void> => {
		const plan = await d1.queryPlan(await selectsIssuedDuring(run));
		assertPlanSearches(
			plan.filter((detail) => /^(SCAN|SEARCH) thread_message /.test(detail)),
			index,
		);
	};

	test("the Starred list reads the starred mail by date", () =>
		assertSearches(
			() => repo.listByStarred(ACCOUNT, { mailboxIds: new Set(FOLDERS) }),
			"thread_message_by_starred",
		));

	test("a search in one folder reads that folder by date", () =>
		assertSearches(
			() =>
				repo.searchByDate(ACCOUNT, {}, { mailboxIds: new Set([FOLDERS[0]]) }),
			"thread_message_by_mailbox_id",
		));
});
