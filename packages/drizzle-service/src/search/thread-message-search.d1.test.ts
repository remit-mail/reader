import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { SearchOptions } from "@remit/data-ports";
import { sql } from "drizzle-orm";
import { DrizzleThreadMessageRepository } from "../repos/thread-message.js";
import { openD1TestStore } from "../test-d1.js";
import { SearchIndex, searchRowid } from "./thread-message-search.js";

const ACCOUNT = "account";
const MESSAGES = 3000;
const PAGE = 50;
// A result costs its match, its id and its mail row, and a page that loses one
// to a filter reads on. A search that visits every message is far past this.
const ROWS_PER_RESULT = 10;

describe("a search for a term every message holds", () => {
	let d1: Awaited<ReturnType<typeof openD1TestStore>>;
	let repo: DrizzleThreadMessageRepository;

	before(async () => {
		d1 = await openD1TestStore("mail", "search");
		repo = new DrizzleThreadMessageRepository(
			d1.store,
			new SearchIndex(d1.store.db, d1.store),
		);
		await d1.store.db.run(sql`
			with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MESSAGES})
			insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, from_name, subject, created_at, updated_at)
			select 'row' || i, ${ACCOUNT}, 'thread' || i, 'message' || i, iif(i % 10 = 0, 'archive', 'inbox'), i, 0, i * 1000, i * 1000, 1, 0, 'none', 0, 0, 'uncategorized', iif(i % 2 = 0, 'Eve', 'Bob'), 'every edition ' || i, 0, 0 from n`);
		// One statement, as D1 in process takes milliseconds for each.
		await d1.store.db.run(sql`
			insert into thread_message_fts (rowid, thread_message_id, account_config_id, mailbox_id, sent_date, list_id, subject, sender, body)
			select ${sql.raw(String(searchRowid(1, "") - searchRowid(0, "")))} * sent_date, thread_message_id, account_config_id, mailbox_id, sent_date, '', subject, from_name, '' from thread_message`);
	});

	after(() => d1.close());

	const searches: Record<string, [SearchOptions, string[] | undefined]> = {
		"over all mail": [{ query: "e" }, undefined],
		"over the folders the web client names": [
			{ query: "e", muted: false },
			["inbox", "archive"],
		],
		"in one small folder": [{ query: "e" }, ["archive"]],
		"for two terms": [{ query: "e ed" }, undefined],
		"up to an early date": [{ query: "e", sentBefore: 1_000_000 }, undefined],
		"before any mail": [{ query: "e", sentBefore: -10_000 }, undefined],
	};

	for (const [name, [search, mailboxIds]] of Object.entries(searches)) {
		test(`reads a page of rows ${name}`, async () => {
			const page = (continuationToken?: string) =>
				repo.searchByDate(ACCOUNT, search, {
					limit: PAGE,
					continuationToken,
					mailboxIds: mailboxIds && new Set(mailboxIds),
					excludeDeleted: true,
				});
			const { continuationToken } = await page();
			for (const token of [undefined, continuationToken]) {
				const rows = await d1.rowsRead(() => page(token));
				assert.ok(rows <= PAGE * ROWS_PER_RESULT, `${rows} rows read`);
			}
		});
	}

	test("reads each match once when a filter rejects them all", async () => {
		const rows = await d1.rowsRead(() =>
			repo.searchByDate(
				ACCOUNT,
				{ query: "e", starred: true },
				{ limit: PAGE },
			),
		);
		assert.ok(rows <= MESSAGES * ROWS_PER_RESULT, `${rows} rows read`);
	});

	test("lists sender matches first, newest first, and every match once", async () => {
		const found: string[] = [];
		let continuationToken: string | undefined;
		do {
			const page = await repo.searchByDate(
				ACCOUNT,
				{ query: "e" },
				{ limit: 400, continuationToken },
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
