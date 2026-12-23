import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ResultList, SearchOptions } from "@remit/data-ports";
import { sql } from "drizzle-orm";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { openSqliteDatabases, syncStores } from "../databases.js";
import { SearchIndex } from "../search/thread-message-search.js";
import { openSqlite } from "../sqlite.js";
import { queryPlan, selectsIssuedDuring } from "../test-query-plan.js";
import { applyMigrationSet } from "../test-shipped-sqlite-schema.js";
import {
	createShippedSqliteDb,
	createShippedSqliteFiles,
	sharedDatabases,
} from "../test-sqlite.js";
import {
	DrizzleThreadMessageRepository,
	TEXT_SEARCH_COUNT_CAP,
} from "./thread-message.js";

const ACCOUNT = "account";
const FOLDERS = ["inbox", "archive", "junk"];
// Two mails a conversation, so the common word is in 1,200 of them.
const MAILS = 2400;

const seed = async (db: Parameters<typeof sharedDatabases>[0]["db"]) => {
	const mails = sql`with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MAILS})`;
	const row = (id: string, folder: ReturnType<typeof sql>) => sql`
		select ${sql.raw(id)}, ${ACCOUNT}, 'thread' || (i / 2), 'message' || i, ${folder}, i, 0, i * 500, i * 500, i % 3 = 0, i % 4 = 0, 'none', i % 5 = 0, i % 11 = 0,
			case i % 3 when 0 then 'personal' when 1 then 'social' else 'uncategorized' end,
			'sender' || (i % 7) || '@example.com', 'every edition' || iif(i % 10 = 0, ' tenth', ''), 0, 0
		from n`;
	const insert = sql`insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, from_email, subject, created_at, updated_at)`;
	await db.run(
		sql`${mails} ${insert} ${row("'row' || i", sql`iif(i % 4 = 0, 'archive', 'inbox')`)}`,
	);
	// The same mail in a second folder, as a label of the server shows it.
	await db.run(
		sql`${mails} ${insert} ${row("'copy' || i", sql`'junk'`)} where i % 6 = 0`,
	);
	await db.run(sql`
		insert into address (address_id, account_config_id, local_part, domain, normalized_email, normalized_compound, flags, created_at, updated_at)
		select value, ${ACCOUNT}, value, 'example.com', value || '@example.com', value, json_object(iif(key = 0, 'muted', iif(key = 1, 'vip', 'wellknown')), json('{"value":true}')), 0, 0
		from json_each('["sender1","sender2","sender3"]')`);
	await db.run(
		sql`${mails} insert into message_label (message_label_id, message_id, label_id, account_config_id, created_at, updated_at)
			select 'label' || i, 'message' || i, 'label', ${ACCOUNT}, 0, 0 from n where i % 9 = 0`,
	);
	await db.run(
		sql`${mails} insert into message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date, envelope_id, root_body_part_id, authenticity, created_at, updated_at)
			select 'message' || i, 'inbox', i, i, 0, 0, 'e', 'b', json_object('dkimMismatch', json(iif(i % 8 = 0, 'true', 'false')), 'signerDomain', 'example.com'), 0, 0 from n`,
	);
};

describe("the count of a text search", () => {
	const { db, sqlite, immediate, close } = createShippedSqliteDb();
	after(close);
	const { mail, search } = syncStores(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
	);
	const index = new SearchIndex(mail.db, search);
	const repo = new DrizzleThreadMessageRepository(mail, index);

	before(async () => {
		await seed(db);
		await index.rebuild();
		// Mail that moved folders, or went, after the index was written.
		await db.run(
			sql`update thread_message set mailbox_id = 'junk' where thread_message_id in ('row10', 'row20', 'row21')`,
		);
		await db.run(
			sql`delete from thread_message where thread_message_id in ('row30', 'row31')`,
		);
	});

	// The listing reads the matches from the index and then their mail, page by
	// page, which is how the count was made before it was one statement.
	const listed = async <T>(
		page: (continuationToken?: string) => Promise<ResultList<T>>,
	): Promise<T[]> => {
		const items: T[] = [];
		let continuationToken: string | undefined;
		do {
			const next = await page(continuationToken);
			items.push(...next.items);
			continuationToken = next.continuationToken;
		} while (continuationToken);
		return items;
	};

	const filters: Record<string, SearchOptions> = {
		"no filter": {},
		"mail of senders who are not muted": { muted: false },
		"mail of muted senders": { muted: true },
		"unread mail": { unread: true },
		"read mail": { unread: false },
		"starred mail": { starred: true },
		"mail with attachments": { attachments: true },
		"two categories": { category: ["personal", "social"] },
		"mail of a trusted sender": { senderTrust: ["vip", "wellknown"] },
		"mail of an unknown sender": { senderTrust: ["unknown"] },
		"mail with a signature of another domain": { dkimMismatch: true },
		"mail with a signature of its own domain": { dkimMismatch: false },
		"a date range": { sentAfter: 200_250, sentBefore: 900_500 },
		"a label": { label: { labelId: "label", folderMailboxIds: ["archive"] } },
		"a sender": { from: "sender4" },
		"a subject": { subject: "edition" },
		"several filters": { muted: false, unread: true, starred: true },
	};
	const words = ["every", "e", "tenth", "every tenth", "every @", "absent"];

	for (const [name, filter] of Object.entries(filters)) {
		test(`counts the conversations the listing holds, with ${name}`, async () => {
			for (const query of name === "no filter" ? words : ["every", "tenth"]) {
				for (const mailboxIds of [FOLDERS, ["archive", "junk"]]) {
					const scope = {
						mailboxIds: new Set(mailboxIds),
						excludeDeleted: true,
					};
					const options = { query, ...filter };
					const rows = await listed((continuationToken) =>
						repo.searchByDate(ACCOUNT, options, {
							...scope,
							continuationToken,
							limit: 500,
						}),
					);
					const threads = new Set(rows.map((row) => row.threadId));
					assert.equal(
						await repo.countThreadsInScope(ACCOUNT, options, scope),
						Math.min(threads.size, TEXT_SEARCH_COUNT_CAP),
						`${query} in ${mailboxIds}`,
					);
				}
			}
		});
	}

	test("stops at the limit, and counts a conversation in two folders once", async () => {
		const count = (query: string) =>
			repo.countThreadsInScope(
				ACCOUNT,
				{ query },
				{ mailboxIds: new Set(FOLDERS) },
			);
		assert.equal(await count("every"), TEXT_SEARCH_COUNT_CAP);
		// 240 mails, and every third is in junk as well.
		assert.equal(await count("tenth"), 240);
	});

	test("counts the mail of one folder, not its conversations", async () => {
		for (const query of words) {
			for (const folder of FOLDERS) {
				const rows = await listed((continuationToken) =>
					repo.searchByMailboxWindow(
						ACCOUNT,
						folder,
						{ query },
						{ excludeDeleted: true, continuationToken },
					),
				);
				assert.equal(
					await repo.countByMailbox(
						ACCOUNT,
						folder,
						{ query },
						{ excludeDeleted: true },
					),
					Math.min(rows.length, TEXT_SEARCH_COUNT_CAP),
					`${query} in ${folder}`,
				);
			}
		}
	});

	test("counts what is left after a position of a filter's mail", async () => {
		const terms = [{ field: "sender" as const, contains: "sender5@" }];
		const rows = await listed((continuationToken) =>
			repo.listByFieldTerms(ACCOUNT, terms, { continuationToken }),
		);
		assert.ok(rows.length > 300);
		for (const at of [0, 1, 200, rows.length - 1]) {
			assert.equal(
				await repo.countByFieldTerms(ACCOUNT, terms, {
					position: rows[at].position,
				}),
				rows.length - at - 1,
			);
		}
	});

	test("finds nothing in no folder", async () => {
		assert.equal(
			await repo.countByFieldTerms(
				ACCOUNT,
				[{ field: "sender", contains: "sender5@" }],
				{ mailboxIds: [] },
			),
			0,
		);
	});

	test("is one statement that looks each match's mail up by its id, whatever the filter", async () => {
		for (const [name, filter] of Object.entries(filters)) {
			const statements = await selectsIssuedDuring(() =>
				repo.countThreadsInScope(
					ACCOUNT,
					{ query: "every", ...filter },
					{ mailboxIds: new Set(FOLDERS), excludeDeleted: true },
				),
			);
			assert.equal(statements.length, 1);
			assert.deepEqual(
				queryPlan(sqlite, statements).filter((step) =>
					/^(SCAN|SEARCH) thread_message(_fts)? /.test(step),
				),
				[
					"SCAN thread_message_fts VIRTUAL TABLE INDEX 0:M8><",
					"SEARCH thread_message USING INDEX sqlite_autoindex_thread_message_1 (thread_message_id=?)",
				],
				name,
			);
		}
	});
});

test("a search is counted from the index's own file, not from one the mail file still has", async () => {
	const directory = await mkdtemp(join(tmpdir(), "search-count-"));
	const paths = createShippedSqliteFiles(directory);
	const old = openSqlite({ filename: paths.mail, mode: "open" });
	applyMigrationSet(old, "search");
	old.close();
	const databases = await openSqliteDatabases(paths);
	try {
		const { mail, search } = syncStores(databases, NODE_SQLITE_LIMITS);
		const index = new SearchIndex(mail.db, search);
		await seed(databases.mail);
		await index.rebuild();
		assert.equal(
			await new DrizzleThreadMessageRepository(mail, index).countThreadsInScope(
				ACCOUNT,
				{ query: "tenth" },
			),
			240,
		);
	} finally {
		await databases.close();
		await rm(directory, { recursive: true });
	}
});
