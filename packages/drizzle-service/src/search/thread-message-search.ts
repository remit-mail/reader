import type { SentDateRange } from "@remit/data-ports";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	gte,
	inArray,
	lt,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { WriteBatch } from "../batch.js";
import { chunk } from "../bound-parameters.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import { inList } from "../repos/in-list.js";
import type { TextCondition } from "../repos/thread-search-predicates.js";
import { messageSearchTextTable } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";

// The FTS5 table the search migration set creates
// (deploy/vps/migrations-sqlite/search). drizzle-kit cannot express a virtual
// table, so its DDL is that committed migration and this declaration only lets
// drizzle build statements against it; no drizzle-kit config reads it.
export const threadMessageSearchTable = sqliteTable("thread_message_fts", {
	rowid: integer("rowid").notNull(),
	threadMessageId: text("thread_message_id").notNull(),
	accountConfigId: text("account_config_id").notNull(),
	mailboxId: text("mailbox_id").notNull(),
	sentDate: integer("sent_date").notNull(),
	listId: text("list_id").notNull(),
	subject: text("subject").notNull(),
	sender: text("sender").notNull(),
	body: text("body").notNull(),
});

type AnyDb = RepositoryDb;

// A document's rowid is the second its message was sent in, then a number that
// counts up within that second. FTS5 returns matches in rowid order, so they
// come newest or oldest second first without a sort. The number orders nothing
// and may change when a document is written again: a search reads a second whole,
// in one statement, and sorts it by sent date and id.
const ROWIDS_PER_SECOND = 2 ** 20;
const LAST_SECOND = 2 ** 33 - 1;

// Read on top of what a page needs: the mail that shares a second with the one a
// page resumes from, and with the last one it holds. It keeps a page one
// statement, and for a word that most mail holds FTS5 collects every match of
// that word once a statement.
const SPARE_MATCHES = 5;

const secondOf = (sentDate: number): number =>
	Math.min(Math.max(Math.floor(sentDate / 1000), 0), LAST_SECOND);

interface RowidRange {
	from: number;
	/** The first rowid after the range. */
	to: number;
}

const rowidsOf = (second: number): RowidRange => ({
	from: second * ROWIDS_PER_SECOND,
	to: (second + 1) * ROWIDS_PER_SECOND,
});

// Every driver binds a number as a float, and FTS5 looks a rowid up only when it
// is an integer; it reads every document otherwise.
const integerOf = (value: number): SQL => sql`cast(${value} as integer)`;

// One past the highest number of the second, or back at its first. A rowid never
// leaves its second, and a second that is full refuses the write.
const nextRowid = (sentDate: number): SQL<number> => {
	const { from, to } = rowidsOf(secondOf(sentDate));
	const first = integerOf(from);
	return sql<number>`(select ${first} + coalesce(max(rowid) + 1 - ${first}, 0) % ${integerOf(ROWIDS_PER_SECOND)} from ${threadMessageSearchTable} where rowid >= ${first} and rowid < ${integerOf(to)})`;
};

// An id is one word to the tokenizer, or a run of words when it holds a
// separator, which a longer id can hold too: the ids are compared as well.
const anyId = (
	column: "thread_message_id" | "account_config_id" | "mailbox_id",
	ids: readonly string[],
): string =>
	`${column} : (${ids.map((id) => `"${id.replaceAll('"', '""')}"`).join(" OR ")})`;

const allOf = (expressions: readonly string[]): string =>
	expressions.map((expression) => `(${expression})`).join(" AND ");

const matching = (expression: string): SQL =>
	sql`${threadMessageSearchTable} match ${expression}`;

const indexedColumns = {
	threadMessageId: threadMessageTable.threadMessageId,
	accountConfigId: threadMessageTable.accountConfigId,
	mailboxId: threadMessageTable.mailboxId,
	sentDate: threadMessageTable.sentDate,
	listId: threadMessageTable.listId,
	subject: threadMessageTable.subject,
	fromName: threadMessageTable.fromName,
	fromEmail: threadMessageTable.fromEmail,
	searchText: messageSearchTextTable.text,
};

interface IndexedRow {
	threadMessageId: string;
	accountConfigId: string;
	mailboxId: string;
	sentDate: number;
	listId: string | null;
	subject: string | null;
	fromName: string | null;
	fromEmail: string | null;
	searchText: string | null;
}

const toDocument = (row: IndexedRow) => ({
	rowid: nextRowid(row.sentDate),
	threadMessageId: row.threadMessageId,
	accountConfigId: row.accountConfigId,
	mailboxId: row.mailboxId,
	sentDate: row.sentDate,
	listId: row.listId ?? "",
	subject: row.subject ?? "",
	sender: `${row.fromName ?? ""} ${row.fromEmail ?? ""}`,
	body: row.searchText ?? "",
});

/** Every second a date range touches; the caller checks each row's own date. */
const rowidsSent = ({
	sentAfter = 0,
	sentBefore = Number.POSITIVE_INFINITY,
}: SentDateRange = {}): RowidRange => ({
	from: rowidsOf(secondOf(sentAfter)).from,
	to: rowidsOf(secondOf(sentBefore - 1)).to,
});

/** The part of a range from this second on, going in `order`. */
const startingAt = (
	range: RowidRange,
	second: number,
	order: "asc" | "desc",
): RowidRange =>
	order === "desc"
		? { from: range.from, to: Math.min(range.to, rowidsOf(second).to) }
		: { from: Math.max(range.from, rowidsOf(second).from), to: range.to };

interface Dated {
	threadMessageId: string;
	sentDate: number;
}

const byDate =
	(order: "asc" | "desc") =>
	(a: Dated, b: Dated): number =>
		(order === "desc" ? b.sentDate - a.sentDate : a.sentDate - b.sentDate) ||
		Number(a.threadMessageId > b.threadMessageId) -
			Number(a.threadMessageId < b.threadMessageId);

/** Where a page of a search resumes: the last match the previous page held. */
export interface SearchPosition {
	rank: number;
	sentDate: number;
	threadMessageId: string;
}

export interface SearchMatch {
	threadMessageId: string;
	/** 1 for a match `first` puts ahead, 0 for the rest. */
	rank: number;
}

export interface SearchScope {
	accountConfigId: string;
	/** The mailboxes in scope; every mailbox of the config when absent. */
	mailboxIds?: readonly string[];
	text: TextCondition;
	/** Narrows what is read; the caller still checks each row's own date. */
	sent?: SentDateRange;
}

export interface MatchQuery extends SearchScope {
	/** An FTS5 expression whose matches come before the others. */
	first?: string;
	order: "asc" | "desc";
	after: SearchPosition | null;
	/** How many matches the caller expects to need. */
	expected: number;
}

const inScope = ({ accountConfigId, mailboxIds, text }: SearchScope): string =>
	allOf([
		anyId("account_config_id", [accountConfigId]),
		...(mailboxIds ? [anyId("mailbox_id", mailboxIds)] : []),
		...text.words,
	]);

const documentsIn = (
	{ accountConfigId, mailboxIds, text }: SearchScope,
	expression: string,
	range: RowidRange,
): SQL | undefined => {
	const table = threadMessageSearchTable;
	return and(
		matching(expression),
		gte(table.rowid, integerOf(range.from)),
		lt(table.rowid, integerOf(range.to)),
		eq(table.accountConfigId, accountConfigId),
		mailboxIds ? inList(table.mailboxId, mailboxIds) : undefined,
		text.scan,
	);
};

/**
 * The documents a search matches, older than `after` when it is given, as a
 * condition for a statement that joins the index with the mail. An empty
 * mailbox scope has no such condition: FTS5 refuses an empty list of terms.
 */
export const matchedDocuments = (
	query: SearchScope,
	after: SearchPosition | null = null,
): SQL | undefined => {
	const { sentDate, threadMessageId } = threadMessageSearchTable;
	const sent = rowidsSent(query.sent);
	return and(
		documentsIn(
			query,
			inScope(query),
			after ? startingAt(sent, secondOf(after.sentDate), "desc") : sent,
		),
		after
			? or(
					lt(sentDate, after.sentDate),
					and(
						eq(sentDate, after.sentDate),
						gt(threadMessageId, after.threadMessageId),
					),
				)
			: undefined,
	);
};

/**
 * The thread-message search index, kept in its own database.
 *
 * It is written after the mail write it follows has committed, and never in
 * the same batch: a write reads the rows it names back from the mail database
 * and makes the index match them, so repeating one is harmless and a missed one
 * is repaired by the next write to that row or by {@link rebuild}.
 *
 * A search is answered here, matched, scoped to its mailboxes and in date
 * order, and the mail database is then asked for the rows of the matches read.
 * The matches come off the index in that order, so a search reads as many as it
 * returns, however many there are.
 */
export class SearchIndex {
	private readonly search: AnyDb;
	private readonly batch: WriteBatch;
	private readonly matchesPerRead: number;
	private readonly documentsPerWrite: number;
	/** The index and the handle that joins it with the mail, for one statement over both. */
	readonly withMail: { db: AnyDb; documents: SQL };

	constructor(
		private readonly mail: AnyDb,
		store: SqliteStore<Record<string, unknown>>,
	) {
		this.search = store.db;
		this.batch = store.batch;
		this.matchesPerRead = store.searchMatchesPerRead;
		this.documentsPerWrite = store.searchDocumentsPerWrite;
		// Named with its database: a mail file that once held the index still has
		// the old one, and SQLite would read that first.
		this.withMail = store.joined
			? {
					db: store.joined,
					documents: sql`search.${threadMessageSearchTable} as ${threadMessageSearchTable}`,
				}
			: { db: mail, documents: sql`${threadMessageSearchTable}` };
	}

	/**
	 * Make the index match the mail database for these thread messages. Another
	 * process can delete one between the read and the write, and nothing leads to
	 * its document after that, so it is looked up once more.
	 */
	async sync(threadMessageIds: readonly string[]): Promise<void> {
		for (const ids of chunk(
			[...new Set(threadMessageIds)],
			this.documentsPerWrite,
		)) {
			const rows = await this.mail
				.select(indexedColumns)
				.from(threadMessageTable)
				.leftJoin(
					messageSearchTextTable,
					eq(messageSearchTextTable.messageId, threadMessageTable.messageId),
				)
				.where(inList(threadMessageTable.threadMessageId, ids));
			await this.replace(ids, rows);
			if (rows.length === 0) continue;
			const indexed = rows.map((row) => row.threadMessageId);
			const left = await this.mail
				.select({ threadMessageId: threadMessageTable.threadMessageId })
				.from(threadMessageTable)
				.where(inList(threadMessageTable.threadMessageId, indexed));
			if (left.length < rows.length) {
				const leftIds = new Set(left.map((row) => row.threadMessageId));
				await this.replace(
					indexed.filter((id) => !leftIds.has(id)),
					[],
				);
			}
		}
	}

	/** Drop the documents of these thread messages, before their rows go. */
	async remove(threadMessageIds: readonly string[]): Promise<void> {
		for (const ids of chunk(threadMessageIds, this.documentsPerWrite)) {
			await this.replace(ids, []);
		}
	}

	private documentsOf(threadMessageIds: readonly string[]): SQL | undefined {
		return and(
			matching(anyId("thread_message_id", threadMessageIds)),
			inList(threadMessageSearchTable.threadMessageId, threadMessageIds),
		);
	}

	// One insert a document, so each counts on from the one before.
	private async replace(
		threadMessageIds: readonly string[],
		rows: readonly IndexedRow[],
	): Promise<void> {
		await this.batch([
			this.search
				.delete(threadMessageSearchTable)
				.where(
					inArray(
						threadMessageSearchTable.rowid,
						this.search
							.select({ rowid: threadMessageSearchTable.rowid })
							.from(threadMessageSearchTable)
							.where(this.documentsOf(threadMessageIds)),
					),
				),
			...rows.map((row) =>
				this.search.insert(threadMessageSearchTable).values(toDocument(row)),
			),
		]);
	}

	async removeAccount(accountConfigId: string): Promise<void> {
		await this.search
			.delete(threadMessageSearchTable)
			.where(eq(threadMessageSearchTable.accountConfigId, accountConfigId));
	}

	/** Drop the documents of these mailboxes, also those whose mail is gone. */
	async removeMailboxes(mailboxIds: readonly string[]): Promise<void> {
		const table = threadMessageSearchTable;
		await this.search.delete(table).where(
			inArray(
				table.rowid,
				this.search
					.select({ rowid: table.rowid })
					.from(table)
					.where(
						and(
							matching(anyId("mailbox_id", mailboxIds)),
							inList(table.mailboxId, mailboxIds),
						),
					),
			),
		);
	}

	/**
	 * Every match in the query's order, in reads that start near `expected` and
	 * double, so a filter that rejects nearly all of them repeats the query a few
	 * times and not once per page. The caller stops once it has enough.
	 *
	 * A read that reaches its limit can stop halfway a second. That second is
	 * left to the next read, so each is read whole, in one statement.
	 */
	async *matches(query: MatchQuery): AsyncGenerator<SearchMatch[]> {
		const { first, after } = query;
		if (query.mailboxIds?.length === 0) return;
		const all = inScope(query);
		const tiers = first
			? [
					{ rank: 1, expression: allOf([all, first]) },
					{ rank: 0, expression: `(${all}) NOT (${first})` },
				]
			: [{ rank: 0, expression: all }];
		const { order } = query;
		const compare = byDate(order);
		let limit = Math.min(query.expected + SPARE_MATCHES, this.matchesPerRead);
		for (const { rank, expression } of tiers) {
			if (after && rank > after.rank) continue;
			const resume = after?.rank === rank ? after : null;
			const inOrder = (found: Dated[]): SearchMatch[][] =>
				chunk(
					found
						.filter((match) => !resume || compare(match, resume) > 0)
						.sort(compare)
						.map(({ threadMessageId }) => ({ threadMessageId, rank })),
					this.matchesPerRead,
				);
			let range = rowidsSent(query.sent);
			if (resume) range = startingAt(range, secondOf(resume.sentDate), order);
			for (;;) {
				const found = await this.read(query, expression, range, limit);
				const last = found.at(-1);
				if (!last || found.length < limit) {
					yield* inOrder(found);
					break;
				}
				const cut = secondOf(last.sentDate);
				const whole = found.filter(
					({ sentDate }) => secondOf(sentDate) !== cut,
				);
				if (whole.length > 0) {
					yield* inOrder(whole);
					range = startingAt(range, cut, order);
				} else {
					yield* inOrder(await this.read(query, expression, rowidsOf(cut)));
					range = startingAt(
						range,
						order === "desc" ? cut - 1 : cut + 1,
						order,
					);
				}
				limit = Math.min(limit * 2, this.matchesPerRead);
			}
		}
	}

	private read(
		query: MatchQuery,
		expression: string,
		range: RowidRange,
		limit = -1,
	) {
		const table = threadMessageSearchTable;
		return this.search
			.select({
				threadMessageId: table.threadMessageId,
				sentDate: table.sentDate,
			})
			.from(table)
			.where(documentsIn(query, expression, range))
			.orderBy(query.order === "desc" ? desc(table.rowid) : asc(table.rowid))
			.limit(limit);
	}

	/**
	 * Whether the index has fallen out of step with the mail database: a
	 * different number of documents than thread messages, as a new or deleted
	 * search database, or a write that died between the two, leaves it.
	 */
	async needsRebuild(): Promise<boolean> {
		const [[documents], [threads]] = await Promise.all([
			this.search.select({ n: count() }).from(threadMessageSearchTable),
			this.mail.select({ n: count() }).from(threadMessageTable),
		]);
		return documents?.n !== threads?.n;
	}

	/** Drop every document and index the whole mail database again. */
	async rebuild(): Promise<number> {
		await this.search.delete(threadMessageSearchTable);
		let indexed = 0;
		let after = "";
		for (;;) {
			const rows = await this.mail
				.select(indexedColumns)
				.from(threadMessageTable)
				.leftJoin(
					messageSearchTextTable,
					eq(messageSearchTextTable.messageId, threadMessageTable.messageId),
				)
				.where(gt(threadMessageTable.threadMessageId, after))
				.orderBy(asc(threadMessageTable.threadMessageId))
				.limit(this.documentsPerWrite);
			const last = rows.at(-1);
			if (!last) return indexed;
			// A live writer may index one of these messages after the delete
			// above, so each page replaces its documents the way sync does.
			await this.replace(
				rows.map((row) => row.threadMessageId),
				rows,
			);
			indexed += rows.length;
			after = last.threadMessageId;
		}
	}
}
