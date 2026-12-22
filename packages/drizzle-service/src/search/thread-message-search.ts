import type { SentDateRange } from "@remit/data-ports";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	inArray,
	lt,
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

// A document takes the slot its id picks, or the next free one, so it sits past
// its own slot by fewer places than there are documents. An index holds fewer
// than MOST_DOCUMENTS. The last millisecond leaves that much room below 2 ** 53,
// past which a number no longer carries a rowid exactly.
const SLOTS_PER_MILLISECOND = 2 ** 11;
const MOST_DOCUMENTS = 2 ** 21;
const LAST_MILLISECOND = (2 ** 53 - MOST_DOCUMENTS) / SLOTS_PER_MILLISECOND - 1;

const firstRowidAt = (sentDate: number): number =>
	Math.min(Math.max(Math.trunc(sentDate), 0), LAST_MILLISECOND) *
	SLOTS_PER_MILLISECOND;

/**
 * The rowid a document asks for: its sent date, then a slot its id picks, in
 * the 53 bits a number carries exactly on every driver. A rowid that follows the
 * date is what lets FTS5 return matches in date order.
 */
export const searchRowid = (
	sentDate: number,
	threadMessageId: string,
): number => {
	let hash = 0;
	for (let index = 0; index < threadMessageId.length; index++) {
		hash = Math.imul(hash ^ threadMessageId.charCodeAt(index), 2654435761);
		hash ^= hash >>> 15;
	}
	return firstRowidAt(sentDate) + ((hash >>> 0) % SLOTS_PER_MILLISECOND);
};

// Every driver binds a number as a float, and FTS5 looks a rowid up only when it
// is an integer; it reads every document otherwise.
const asRowid = (rowid: number): SQL => sql`cast(${rowid} as integer)`;

// The rowid asked for, or the next free one when another document holds it.
const freeRowid = (rowid: number): SQL<number> =>
	sql<number>`case when exists (select 1 from ${threadMessageSearchTable} where rowid = ${asRowid(rowid)}) then (select held.rowid + 1 from ${threadMessageSearchTable} held where held.rowid >= ${asRowid(rowid)} and not exists (select 1 from ${threadMessageSearchTable} following where following.rowid = held.rowid + 1) order by held.rowid limit 1) else ${asRowid(rowid)} end`;

// A position without a rowid resumes at the edge of its millisecond, which
// repeats that moment's messages where a guess could skip one.
const resumeRowid = (
	{ rowid, sentDate }: SearchPosition,
	order: "asc" | "desc",
): number =>
	rowid ??
	(order === "desc"
		? firstRowidAt(sentDate) + SLOTS_PER_MILLISECOND
		: firstRowidAt(sentDate) - 1);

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

const toDocument = (row: IndexedRow, rowid: number) => ({
	rowid: freeRowid(rowid),
	threadMessageId: row.threadMessageId,
	accountConfigId: row.accountConfigId,
	mailboxId: row.mailboxId,
	sentDate: row.sentDate,
	listId: row.listId ?? "",
	subject: row.subject ?? "",
	sender: `${row.fromName ?? ""} ${row.fromEmail ?? ""}`,
	body: row.searchText ?? "",
});

/** Where a page of a search resumes: the last match the previous page held. */
export interface SearchPosition {
	rank: number;
	sentDate: number;
	threadMessageId: string;
	/** Absent from a position an earlier version handed out. */
	rowid?: number;
}

export interface SearchMatch {
	threadMessageId: string;
	rowid: number;
	/** 1 for a match `first` puts ahead, 0 for the rest. */
	rank: number;
}

export interface MatchQuery {
	accountConfigId: string;
	/** The mailboxes in scope; every mailbox of the config when absent. */
	mailboxIds?: readonly string[];
	text: TextCondition;
	/** An FTS5 expression whose matches come before the others. */
	first?: string;
	/** Narrows what is read; the caller still checks each row's own date. */
	sent?: SentDateRange;
	order: "asc" | "desc";
	after: SearchPosition | null;
	/** How many matches the caller expects to need. */
	expected: number;
}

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

	constructor(
		private readonly mail: AnyDb,
		store: SqliteStore<Record<string, unknown>>,
	) {
		this.search = store.db;
		this.batch = store.batch;
		this.matchesPerRead = store.searchMatchesPerRead;
		this.documentsPerWrite = store.searchDocumentsPerWrite;
	}

	/** Make the index match the mail database for these thread messages. */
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
		}
	}

	private documentsOf(threadMessageIds: readonly string[]): SQL | undefined {
		return and(
			matching(anyId("thread_message_id", threadMessageIds)),
			inList(threadMessageSearchTable.threadMessageId, threadMessageIds),
		);
	}

	// One insert a document, so each finds its free rowid after the ones before.
	// A document that keeps its date keeps its rowid: moved, it could cross the
	// position a page resumes from and be skipped.
	private async replace(
		threadMessageIds: readonly string[],
		rows: readonly IndexedRow[],
	): Promise<void> {
		const documents = await this.search
			.select({
				rowid: threadMessageSearchTable.rowid,
				threadMessageId: threadMessageSearchTable.threadMessageId,
				sentDate: threadMessageSearchTable.sentDate,
			})
			.from(threadMessageSearchTable)
			.where(this.documentsOf(threadMessageIds));
		const held = new Map(documents.map((d) => [d.threadMessageId, d]));
		const rowidFor = ({ threadMessageId, sentDate }: IndexedRow): number => {
			const document = held.get(threadMessageId);
			return document?.sentDate === sentDate
				? document.rowid
				: searchRowid(sentDate, threadMessageId);
		};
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
				this.search
					.insert(threadMessageSearchTable)
					.values(toDocument(row, rowidFor(row))),
			),
		]);
	}

	async removeAccount(accountConfigId: string): Promise<void> {
		await this.search
			.delete(threadMessageSearchTable)
			.where(eq(threadMessageSearchTable.accountConfigId, accountConfigId));
	}

	/**
	 * Every match in the query's order, in reads that start at `expected` and
	 * double, so a filter that rejects nearly all of them repeats the query a few
	 * times and not once per page. The caller stops once it has enough.
	 */
	async *matches(query: MatchQuery): AsyncGenerator<SearchMatch[]> {
		const { first, after } = query;
		if (query.mailboxIds?.length === 0) return;
		const all = allOf([
			anyId("account_config_id", [query.accountConfigId]),
			...(query.mailboxIds ? [anyId("mailbox_id", query.mailboxIds)] : []),
			...query.text.words,
		]);
		const tiers = first
			? [
					{ rank: 1, expression: allOf([all, first]) },
					{ rank: 0, expression: `(${all}) NOT (${first})` },
				]
			: [{ rank: 0, expression: all }];
		let limit = query.expected;
		for (const { rank, expression } of tiers) {
			if (after && rank > after.rank) continue;
			let past = after?.rank === rank ? resumeRowid(after, query.order) : null;
			for (;;) {
				const found = await this.read(query, expression, past, limit);
				const last = found.at(-1);
				if (last) {
					yield found.map((match) => ({ ...match, rank }));
				}
				if (!last || found.length < limit) break;
				past = last.rowid;
				limit = Math.min(limit * 2, this.matchesPerRead);
			}
		}
	}

	// FTS5 takes one bound a side, so the position and the date range share it.
	// The range ends past every place a document dated in it can have taken.
	private read(
		query: MatchQuery,
		expression: string,
		past: number | null,
		limit: number,
	) {
		const table = threadMessageSearchTable;
		const { sentAfter = 0, sentBefore = Number.POSITIVE_INFINITY } =
			query.sent ?? {};
		const oldest = firstRowidAt(sentAfter) - 1;
		const newest =
			firstRowidAt(sentBefore - 1) + SLOTS_PER_MILLISECOND + MOST_DOCUMENTS;
		const descending = query.order === "desc";
		return this.search
			.select({ rowid: table.rowid, threadMessageId: table.threadMessageId })
			.from(table)
			.where(
				and(
					matching(expression),
					gt(table.rowid, asRowid(descending ? oldest : (past ?? oldest))),
					lt(table.rowid, asRowid(descending ? (past ?? newest) : newest)),
					eq(table.accountConfigId, query.accountConfigId),
					query.mailboxIds
						? inList(table.mailboxId, query.mailboxIds)
						: undefined,
					query.text.scan,
				),
			)
			.orderBy(descending ? desc(table.rowid) : asc(table.rowid))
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
		let after: string | null = "";
		while (after !== null) {
			const page = await this.rebuildPage(after);
			indexed += page.indexed;
			after = page.next;
		}
		return indexed;
	}

	/**
	 * Index one page of the mail database and say where the next one starts,
	 * null after the last. A host that cannot hold its database for a whole
	 * rebuild runs these between its other work. A page replaces the documents
	 * it writes, so a live writer or a repeated page does no harm.
	 */
	async rebuildPage(
		after: string,
	): Promise<{ indexed: number; next: string | null }> {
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
		if (!last) return { indexed: 0, next: null };
		await this.replace(
			rows.map((row) => row.threadMessageId),
			rows,
		);
		return { indexed: rows.length, next: last.threadMessageId };
	}
}
