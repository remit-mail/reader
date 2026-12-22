import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { SearchOptions } from "@remit/data-ports";
import { sql } from "drizzle-orm";
import { DrizzleThreadMessageRepository } from "../repos/thread-message.js";
import { openD1TestStore } from "../test-d1.js";
import { SearchIndex } from "./thread-message-search.js";

const ACCOUNT = "account";
const MESSAGES = 300;
const PAGE = 5;
// A result costs its match, its id and its mail row, and a page that loses one
// to a filter reads on. A search that visits every message is far past this.
const ROWS_PER_RESULT = 10;

describe("a search for a term every message holds", () => {
	type D1 = Awaited<ReturnType<typeof openD1TestStore>>;
	let mail: D1;
	let search: D1;
	let repo: DrizzleThreadMessageRepository;

	const rowsRead = async <T>(run: () => Promise<T>) => {
		const inMail = await mail.rowsRead(() => search.rowsRead(run));
		return {
			result: inMail.result.result,
			rows: inMail.rows + inMail.result.rows,
		};
	};

	before(async () => {
		[mail, search] = await Promise.all([
			openD1TestStore("mail"),
			openD1TestStore("search"),
		]);
		const index = new SearchIndex(mail.store.db, search.store);
		repo = new DrizzleThreadMessageRepository(mail.store, index);
		await mail.store.db.run(sql`
			with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MESSAGES})
			insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, from_name, subject, created_at, updated_at)
			select 'row' || i, ${ACCOUNT}, 'thread' || i, 'message' || i, iif(i % 10 = 0, 'archive', 'inbox'), i, 0, i * 1000, i * 1000, 1, 0, 'none', 0, 0, 'uncategorized', iif(i % 2 = 0, 'Eve', 'Bob'), 'every edition ' || i, 0, 0 from n`);
		await index.rebuild();
	});

	after(() => Promise.all([mail.close(), search.close()]));

	const searches: Record<string, [SearchOptions, string[]?]> = {
		"over all mail": [{ query: "e" }],
		"over the folders the web client names": [
			{ query: "e", muted: false },
			["inbox", "archive"],
		],
		"in one small folder": [{ query: "e" }, ["archive"]],
		"for two terms": [{ query: "e ed" }],
		"up to an early date": [{ query: "e", sentBefore: 100_000 }],
	};

	for (const [name, [options, mailboxIds]] of Object.entries(searches)) {
		test(`reads a page of rows ${name}`, async () => {
			const page = (continuationToken?: string) =>
				rowsRead(() =>
					repo.searchByDate(ACCOUNT, options, {
						limit: PAGE,
						continuationToken,
						mailboxIds: mailboxIds && new Set(mailboxIds),
						excludeDeleted: true,
					}),
				);
			const first = await page();
			assert.ok(first.result.continuationToken);
			const next = await page(first.result.continuationToken);
			const ids = new Set<string>();
			for (const { result, rows } of [first, next]) {
				for (const item of result.items) ids.add(item.threadMessageId);
				assert.ok(rows <= PAGE * ROWS_PER_RESULT, `${rows} rows read`);
			}
			assert.equal(ids.size, 2 * PAGE);
		});
	}

	test("reads next to nothing for a date range that holds no mail", async () => {
		const { result, rows } = await rowsRead(() =>
			repo.searchByDate(ACCOUNT, { query: "e", sentAfter: 10_000_000 }),
		);
		assert.deepEqual(result.items, []);
		assert.ok(rows <= PAGE, `${rows} rows read`);
	});

	test("reads each match once when a filter rejects them all", async () => {
		const { result, rows } = await rowsRead(() =>
			repo.searchByDate(
				ACCOUNT,
				{ query: "e", starred: true },
				{ limit: PAGE },
			),
		);
		assert.deepEqual(result.items, []);
		assert.ok(rows <= MESSAGES * 5, `${rows} rows read`);
	});

	test("lists sender matches first, newest first, and every match once", async () => {
		const found: string[] = [];
		let continuationToken: string | undefined;
		do {
			const page = await repo.searchByDate(
				ACCOUNT,
				{ query: "e" },
				{ limit: 90, continuationToken },
			);
			found.push(...page.items.map((item) => item.threadMessageId));
			continuationToken = page.continuationToken;
		} while (continuationToken);

		const newestFirst = Array.from(
			{ length: MESSAGES },
			(_, index) => MESSAGES - index,
		);
		assert.deepEqual(
			found,
			[
				...newestFirst.filter((i) => i % 2 === 0),
				...newestFirst.filter((i) => i % 2 === 1),
			].map((i) => `row${i}`),
		);
	});
});
