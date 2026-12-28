import {
	type CreateThreadMessageInput,
	type IThreadMessageRepository,
	type LabelScope,
	type PositionedThreadMessage,
	type ResultList,
	type SearchOptions,
	type SentDateRange,
	TEXT_SEARCH_COUNT_CAP,
	type ThreadMessageFieldTerm,
	type ThreadMessageItem,
	type UpdateThreadMessageInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { BadRequestError } from "@remit/data-ports/errors";
import { SenderTrust } from "@remit/domain-enums";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	lte,
	not,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import type { WriteBatch } from "../batch.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import { NotFoundError } from "../error.js";
import { deterministicBase36Id } from "../id.js";
import { addressTable } from "../schema/i4-address.js";
import { messageTable } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { messageLabelTable } from "../schema.js";
import {
	matchedDocuments,
	type SearchIndex,
	type SearchMatch,
	type SearchPosition,
	threadMessageSearchTable,
} from "../search/thread-message-search.js";
import { inList } from "./in-list.js";
import { insertWhere } from "./sighted-mail.js";
import { messageExists } from "./still-there.js";
import {
	fromContains,
	isNarrowableTerm,
	listIdMatch,
	senderMatch,
	subjectContains,
	type TextCondition,
	textCondition,
} from "./thread-search-predicates.js";

type DB = RepositoryDb;

export const deriveThreadMessageId = (
	threadId: string,
	messageId: string,
): string => deterministicBase36Id(`threadmsg:${threadId}:${messageId}`);

// ─── Constants ────────────────────────────────────────────────────────────────

export const THREAD_SEARCH_MAX_LIMIT = 500;

/** Page size used when a list caller supplies no explicit limit. */
const DEFAULT_LIST_LIMIT = 100;

export const clampThreadSearchLimit = (limit?: number): number => {
	if (limit === undefined || !Number.isFinite(limit)) {
		return THREAD_SEARCH_MAX_LIMIT;
	}
	return Math.min(Math.max(Math.trunc(limit), 1), THREAD_SEARCH_MAX_LIMIT);
};

// ─── Cursor ──────────────────────────────────────────────────────────────────

type DateCursor = { s: number; id: string };
type AccountCursor = { id: string };
type RankedDateCursor = { v: 2; r: number; s: number; id: string };

function encodeRankedDateCursor(
	rank: number,
	sentDate: number,
	threadMessageId: string,
): string {
	return Buffer.from(
		JSON.stringify({ v: 2, r: rank, s: sentDate, id: threadMessageId }),
	).toString("base64");
}

function decodeSearchCursor(token: string): RankedDateCursor {
	const decoded = decodeToken(token, "base64");
	if (
		decoded.v !== 2 ||
		typeof decoded.r !== "number" ||
		typeof decoded.s !== "number" ||
		typeof decoded.id !== "string"
	) {
		throw new BadRequestError("Invalid continuationToken");
	}
	return { v: 2, r: decoded.r, s: decoded.s, id: decoded.id };
}

function encodeDateCursor(sentDate: number, threadMessageId: string): string {
	return Buffer.from(
		JSON.stringify({ s: sentDate, id: threadMessageId }),
	).toString("base64");
}

function decodeDateCursor(token: string): DateCursor {
	const decoded = decodeToken(token, "base64");
	if (typeof decoded.s !== "number" || typeof decoded.id !== "string") {
		throw new BadRequestError("Invalid continuationToken");
	}
	return { s: decoded.s, id: decoded.id };
}

function encodeAccountCursor(threadMessageId: string): string {
	return Buffer.from(JSON.stringify({ id: threadMessageId })).toString(
		"base64",
	);
}

function decodeAccountCursor(token: string): AccountCursor {
	const decoded = decodeToken(token, "base64");
	if (typeof decoded.id !== "string") {
		throw new BadRequestError("Invalid continuationToken");
	}
	return { id: decoded.id };
}

// ─── Schema ──────────────────────────────────────────────────────────────────

type Row = typeof threadMessageTable.$inferSelect;

// ─── Row mapping ─────────────────────────────────────────────────────────────

function toItem(row: Row): ThreadMessageItem {
	return {
		threadMessageId: row.threadMessageId,
		accountConfigId: row.accountConfigId,
		threadId: row.threadId,
		messageId: row.messageId,
		mailboxId: row.mailboxId,
		referenceOrder: row.referenceOrder,
		internalDate: row.internalDate,
		sentDate: row.sentDate,
		isRead: row.isRead,
		hasAttachment: row.hasAttachment,
		star: row.star as ThreadMessageItem["star"],
		hasStars: row.hasStars,
		isDeleted: row.isDeleted,
		category: row.category as ThreadMessageItem["category"],
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.messageIdHeader !== null
			? { messageIdHeader: row.messageIdHeader }
			: {}),
		...(row.inReplyTo !== null ? { inReplyTo: row.inReplyTo } : {}),
		...(row.fromEmail !== null ? { fromEmail: row.fromEmail } : {}),
		...(row.fromName !== null ? { fromName: row.fromName } : {}),
		...(row.subject !== null ? { subject: row.subject } : {}),
		...(row.snippet !== null ? { snippet: row.snippet } : {}),
		...(row.listId !== null ? { listId: row.listId } : {}),
	};
}

// ─── Search predicates ────────────────────────────────────────────────────────

// The accent-/case-insensitive word-prefix predicates are the one
// engine-specific text-search seam; they live in ./thread-search-predicates.ts
// (the FTS5 unicode61 index, with a substring scan for substring field terms,
// RFC 036 D4).

/**
 * Whether the row's From address meets `condition`, as a correlated subquery
 * over the Address table.
 *
 * Muting and trust are flags on the address rather than columns on the row —
 * the read path denormalizes them onto the response afterwards, which is too
 * late to count or page by.
 * `normalized_email` is written folded, on the same rule the fold here applies,
 * so the two meet. Both sides are already scoped to one account config, and
 * correlating on that rather than binding it keeps the predicate usable from
 * every caller without threading the id through.
 */
const senderAddressWith = (condition: SQL): SQL =>
	sql`exists (select 1 from ${addressTable} where ${addressTable.accountConfigId} = ${threadMessageTable.accountConfigId} and ${addressTable.normalizedEmail} = lower(coalesce(${threadMessageTable.fromEmail}, '')) and ${condition})`;

const senderFlag = (name: "muted" | "vip" | "wellknown"): SQL =>
	sql`(coalesce(json_extract(coalesce(nullif(${addressTable.flags}, ''), '{}'), ${`$.${name}.value`}), 0) = 1)`;

const mutedSender = (): SQL => senderAddressWith(senderFlag("muted"));

/**
 * The same question as {@link mutedSender}, with the muted senders read once,
 * for a count that asks it of every unread mail.
 */
const mutedSenderOf = (accountConfigId: string): SQL =>
	sql`lower(coalesce(${threadMessageTable.fromEmail}, '')) in (select ${addressTable.normalizedEmail} from ${addressTable} where ${addressTable.accountConfigId} = ${accountConfigId} and ${senderFlag("muted")})`;

// Written out, not bound: SQLite uses the partial index
// `thread_message_unread_by_mailbox` only for a query that states its condition.
const isRead = (read: boolean): SQL =>
	sql`${threadMessageTable.isRead} = ${sql.raw(String(read))}`;

const senderTrustIs = (
	trust: NonNullable<SearchOptions["senderTrust"]>[number],
): SQL => {
	if (trust === SenderTrust.Vip) return senderAddressWith(senderFlag("vip"));
	if (trust === SenderTrust.Wellknown) {
		return senderAddressWith(
			sql`${senderFlag("wellknown")} and not ${senderFlag("vip")}`,
		);
	}
	return sql`not ${senderAddressWith(sql`(${senderFlag("vip")} or ${senderFlag("wellknown")})`)}`;
};

const dkimMismatchIs = (mismatch: boolean): SQL =>
	sql`exists (select 1 from ${messageTable} where ${messageTable.messageId} = ${threadMessageTable.messageId} and ${
		mismatch
			? sql`json_extract(${messageTable.authenticity}, '$.dkimMismatch') = 1`
			: sql`json_extract(${messageTable.authenticity}, '$.dkimMismatch') = 0 and json_extract(${messageTable.authenticity}, '$.signerDomain') is not null`
	})`;

const inLabel = (label: LabelScope): SQL =>
	sql`(${inList(threadMessageTable.mailboxId, label.folderMailboxIds)} or exists (select 1 from ${messageLabelTable} where ${messageLabelTable.messageId} = ${threadMessageTable.messageId} and ${messageLabelTable.labelId} = ${label.labelId}))`;

// The columns the search index is built from, and the snippet, which body sync
// writes after the body's search text; an update that sets none of them leaves
// the index as it is.
const touchesSearchIndex = (input: UpdateThreadMessageInput): boolean =>
	input.mailboxId !== undefined ||
	input.sentDate !== undefined ||
	input.listId !== undefined ||
	input.subject !== undefined ||
	input.fromName !== undefined ||
	input.fromEmail !== undefined ||
	input.snippet !== undefined;

const queryTerms = (query: string | undefined): string[] =>
	query ? query.split(/\s+/).filter(Boolean) : [];

// The parts of a search: the text condition, over the search index, the
// conditions over the thread message row itself, and the label, which decides
// where a read without text starts.
interface SearchConditions {
	text: TextCondition | undefined;
	row: SQL[];
	label?: LabelScope;
	sent: SentDateRange;
}

const NO_SEARCH: SearchConditions = { text: undefined, row: [], sent: {} };

const sentDateConditions = (range: SentDateRange): SQL[] => [
	...(range.sentAfter === undefined
		? []
		: [gte(threadMessageTable.sentDate, range.sentAfter)]),
	...(range.sentBefore === undefined
		? []
		: [lt(threadMessageTable.sentDate, range.sentBefore)]),
];

// Translate SearchOptions into conditions: subject/from/query as indexed text
// predicates, muted as a subquery over the sender's address, the rest as plain
// column equalities. A multi-word `query` matches rows where every token
// appears in the subject, the from fields or the body preview (AND across
// tokens, OR across fields) — the same shape as the DynamoDB model.
function buildSearchConditions(
	search: SearchOptions,
	muted: (text: TextCondition | undefined) => SQL = mutedSender,
): SearchConditions {
	const text = textCondition([
		{ columns: ["subject"], terms: search.subject ? [search.subject] : [] },
		{ columns: ["sender"], terms: search.from ? [search.from] : [] },
		{
			columns: ["subject", "sender", "body"],
			terms: queryTerms(search.query),
		},
	]);

	const row: SQL[] = [];
	if (search.muted !== undefined) {
		row.push(search.muted ? muted(text) : sql`not ${muted(text)}`);
	}
	if (search.unread !== undefined) {
		row.push(isRead(!search.unread));
	}
	if (search.starred !== undefined) {
		row.push(eq(threadMessageTable.hasStars, search.starred));
	}
	if (search.attachments !== undefined) {
		row.push(eq(threadMessageTable.hasAttachment, search.attachments));
	}
	// An equality over a column on the row, so it sits inside the keyset window
	// rather than filtering what the window returned: a page is a full page of
	// matches however rare the category is. Served by
	// tm_by_mailbox_category_date.
	if (search.category?.length) {
		row.push(inArray(threadMessageTable.category, search.category));
	}
	if (search.senderTrust?.length) {
		row.push(
			sql`(${sql.join(search.senderTrust.map(senderTrustIs), sql` or `)})`,
		);
	}
	if (search.dkimMismatch !== undefined) {
		row.push(dkimMismatchIs(search.dkimMismatch));
	}
	row.push(...sentDateConditions(search));

	return { text, row, label: search.label, sent: search };
}

const fieldTermCondition = (term: ThreadMessageFieldTerm): SQL => {
	if (term.field === "subject") return subjectContains(term.contains);
	if (term.field === "listId") return listIdMatch(term.contains);
	return fromContains(term.contains);
};

// Combine the caller's terms into one condition, or `undefined` when there are
// none — an empty set narrows nothing, which is what both operators mean here.
//
// A term this engine cannot evaluate faithfully ({@link isNarrowableTerm}) is
// left out rather than emitted: under `and` a missing conjunct only widens the
// candidate set, which the caller refines anyway, but under `or` a missing
// branch loses matches outright, so the whole narrowing goes.
function buildFieldTermCondition(
	terms: readonly ThreadMessageFieldTerm[],
	operator: "and" | "or",
): TextCondition | undefined {
	const narrowable = terms.filter((term) => isNarrowableTerm(term.contains));
	if (operator === "or" && narrowable.length !== terms.length) return undefined;
	const conditions = narrowable.map(fieldTermCondition);
	if (conditions.length === 0) return undefined;
	return {
		words: [],
		scan: operator === "or" ? or(...conditions) : and(...conditions),
	};
}

interface PageQuery {
	accountConfigId: string;
	mailboxIds?: readonly string[];
	text: TextCondition | undefined;
	/** The matches to list before the others, in the search index's terms. */
	first?: string;
	/** The range `row` holds, for the search index to start and stop at. */
	sent: SentDateRange;
	row: Array<SQL | undefined>;
	label?: LabelScope;
	order: "asc" | "desc";
	after: SearchPosition | null;
	limit: number;
	/** Read each of `mailboxIds` on its own; for a listing of a few folders. */
	perFolder?: boolean;
}

type RankedRow = Row & { rank: number };

type RowQuery = Pick<
	PageQuery,
	"accountConfigId" | "mailboxIds" | "row" | "order" | "after"
>;

// What a query without text asks of a row, besides whose it is and where.
const rowConditions = (query: RowQuery): SQL | undefined =>
	and(
		...query.row,
		sentDateCursorCond(
			query.order,
			query.after && {
				s: query.after.sentDate,
				id: query.after.threadMessageId,
			},
		),
	);

const rowsInFolders = (
	query: RowQuery,
	folders: SQL | undefined,
): SQL | undefined =>
	and(
		eq(threadMessageTable.accountConfigId, query.accountConfigId),
		folders,
		rowConditions(query),
	);

// The mail the labels were applied to, for a read that names `message_label`
// first in a CROSS JOIN: SQLite keeps that order, so it reads the labels' rows
// and looks each message up. The unary plus leaves `message_id` as the only column
// that lookup can use an index on; every other index starts at the account and
// would walk its mail once per labelled message.
const appliedLabelRows = (
	query: RowQuery,
	labelIds: readonly string[],
): SQL | undefined =>
	and(
		eq(messageLabelTable.accountConfigId, query.accountConfigId),
		inList(messageLabelTable.labelId, labelIds),
		eq(threadMessageTable.messageId, messageLabelTable.messageId),
		sql`+${threadMessageTable.accountConfigId} = ${query.accountConfigId}`,
		query.mailboxIds
			? inList(threadMessageTable.mailboxId, query.mailboxIds)
			: undefined,
		rowConditions(query),
	);

type MailScope = Pick<
	PageQuery,
	"accountConfigId" | "mailboxIds" | "label" | "row"
>;

// What a search asks of the mail behind a match, which the index can be behind
// on: the mail may have moved to another folder since. The unary plus leaves the
// id as the only column the lookup can use an index on. With an unread or category
// filter SQLite would otherwise read a whole folder for each match.
const mailInScope = (query: MailScope): SQL | undefined =>
	and(
		sql`+${threadMessageTable.accountConfigId} = ${query.accountConfigId}`,
		query.mailboxIds
			? inList(threadMessageTable.mailboxId, query.mailboxIds)
			: undefined,
		query.label ? inLabel(query.label) : undefined,
		...query.row,
	);

const labelFolders = (
	label: LabelScope,
	mailboxIds: ReadonlySet<string> | undefined,
): string[] =>
	label.folderMailboxIds.filter(
		(mailboxId) => !mailboxIds || mailboxIds.has(mailboxId),
	);

type CountUnit = "rows" | "threads";

const countedId = (unit: CountUnit) =>
	unit === "threads"
		? threadMessageTable.threadId
		: threadMessageTable.threadMessageId;

const countDistinct = (id: SQLWrapper): SQL<number> =>
	sql<number>`cast(count(distinct ${id}) as int)`;

const bySentDate =
	(order: "asc" | "desc") =>
	(a: Row, b: Row): number =>
		(order === "desc" ? b.sentDate - a.sentDate : a.sentDate - b.sentDate) ||
		(a.threadMessageId < b.threadMessageId ? -1 : 1);

const positionOf = (cursor: DateCursor | RankedDateCursor | null) =>
	cursor
		? {
				rank: "r" in cursor ? cursor.r : 0,
				sentDate: cursor.s,
				threadMessageId: cursor.id,
			}
		: null;

// Keyset cursor over (sent_date, thread_message_id). `desc` walks newest→oldest,
// `asc` oldest→newest; the id tiebreak keeps paging stable across equal dates.
// The date bound stands on its own, outside the OR, so an index that ends in
// `sent_date` starts at the cursor.
function sentDateCursorCond(
	order: "asc" | "desc",
	cursor: DateCursor | null,
): SQL | undefined {
	if (!cursor) return undefined;
	const [upTo, past] = order === "desc" ? [lte, lt] : [gte, gt];
	return and(
		upTo(threadMessageTable.sentDate, cursor.s),
		or(
			past(threadMessageTable.sentDate, cursor.s),
			gt(threadMessageTable.threadMessageId, cursor.id),
		),
	);
}

const sentDateOrder = (order: "asc" | "desc"): SQL[] => [
	order === "desc"
		? desc(threadMessageTable.sentDate)
		: asc(threadMessageTable.sentDate),
	asc(threadMessageTable.threadMessageId),
];

// ─── Repository ──────────────────────────────────────────────────────────────

export class DrizzleThreadMessageRepository
	implements IThreadMessageRepository
{
	private readonly db: DB;
	private readonly batch: WriteBatch;

	constructor(
		store: SqliteStore<Record<string, unknown>>,
		private readonly search: SearchIndex,
	) {
		this.db = store.db;
		this.batch = store.batch;
	}

	private async rowsByDate(
		query: PageQuery,
		folders: SQL | undefined,
	): Promise<Row[]> {
		return this.db
			.select()
			.from(threadMessageTable)
			.where(rowsInFolders(query, folders))
			.orderBy(...sentDateOrder(query.order))
			.limit(query.limit);
	}

	/**
	 * One page read from each folder on its own, and from the label's applied
	 * mail, then merged. One date-ordered read over several folders would walk
	 * the mail of every other folder until the page is full.
	 */
	private async mergedRowsByDate(
		query: PageQuery,
		folderIds: readonly string[],
	): Promise<Row[]> {
		const reads: PromiseLike<Row[]>[] = folderIds.map((mailboxId) =>
			this.rowsByDate(query, eq(threadMessageTable.mailboxId, mailboxId)),
		);
		if (query.label) {
			reads.push(
				this.db
					.select(getTableColumns(threadMessageTable))
					.from(messageLabelTable)
					.crossJoin(threadMessageTable)
					.where(appliedLabelRows(query, [query.label.labelId]))
					.orderBy(...sentDateOrder(query.order))
					.limit(query.limit),
			);
		}
		const rows = new Map(
			(await Promise.all(reads))
				.flat()
				.map((row) => [row.threadMessageId, row]),
		);
		const merged = [...rows.values()].sort(bySentDate(query.order));
		// A negative limit is no limit, as it is to SQLite in the reads above.
		return query.limit < 0 ? merged : merged.slice(0, query.limit);
	}

	private async rowsWithoutText(query: PageQuery): Promise<Row[]> {
		const { label, mailboxIds } = query;
		if (label) {
			return this.mergedRowsByDate(
				query,
				labelFolders(label, mailboxIds && new Set(mailboxIds)),
			);
		}
		if (query.perFolder && mailboxIds) {
			return this.mergedRowsByDate(query, mailboxIds);
		}
		return this.rowsByDate(
			query,
			mailboxIds
				? inArray(threadMessageTable.mailboxId, [...mailboxIds])
				: undefined,
		);
	}

	/**
	 * One page of rows in date order (ranked first when asked). Without a text
	 * condition it reads the mail database alone. With one, the search
	 * index hands over the matches in order and the mail database keeps the ones
	 * its own conditions accept, until the page is full or the matches run out.
	 */
	private async page(query: PageQuery): Promise<RankedRow[]> {
		if (!query.text) {
			const rows = await this.rowsWithoutText(query);
			return rows.map((row) => ({ ...row, rank: 0 }));
		}

		const page: RankedRow[] = [];
		const { text, limit } = query;
		for await (const matches of this.search.matches({
			...query,
			text,
			expected: limit,
		})) {
			const rows = await this.matchedRows(query, matches);
			const byId = new Map(rows.map((row) => [row.threadMessageId, row]));
			for (const { threadMessageId, rank } of matches) {
				const row = byId.get(threadMessageId);
				if (row) page.push({ ...row, rank });
				if (page.length === limit) return page;
			}
		}
		return page;
	}

	/**
	 * The mail rows behind the matches of one read, kept to the query's folder
	 * scope and row conditions: a match the index still holds for a row
	 * that has since moved folders, or gone, does not come back. The matches come
	 * first in a CROSS JOIN, an order SQLite keeps, so each row is looked up by
	 * its id. Given the choice, SQLite reads whole folders or date ranges and
	 * compares the ids last.
	 */
	private matchedRows(
		query: MailScope,
		matches: readonly SearchMatch[],
	): PromiseLike<Row[]> {
		const ids = matches.map((match) => match.threadMessageId);
		return this.db
			.select(getTableColumns(threadMessageTable))
			.from(sql`json_each(${JSON.stringify(ids)}) matched`)
			.crossJoin(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.threadMessageId, sql`matched.value`),
					mailInScope(query),
				),
			);
	}

	/** The mail in the labels' folders, once for each label that has the folder. */
	private labelFolderMail(
		query: RowQuery,
		labels: readonly LabelScope[],
		unit: CountUnit,
	) {
		const mailboxIds = query.mailboxIds && new Set(query.mailboxIds);
		const folders = labels.flatMap((label) =>
			labelFolders(label, mailboxIds).map((folder) => [label.labelId, folder]),
		);
		return this.db
			.select({
				labelId: sql<string>`label_folder.value->>0`.as("label_id"),
				id: countedId(unit),
			})
			.from(sql`json_each(${JSON.stringify(folders)}) label_folder`)
			.crossJoin(threadMessageTable)
			.where(
				rowsInFolders(
					query,
					sql`${threadMessageTable.mailboxId} = label_folder.value->>1`,
				),
			);
	}

	/**
	 * A label's count, from the rows it was applied to and the mail in its
	 * folders. A message that is both counts once.
	 */
	private async countLabel(
		query: RowQuery,
		label: LabelScope,
		unit: CountUnit,
	): Promise<number> {
		const labelled = unionAll(
			this.db
				.select({ labelId: messageLabelTable.labelId, id: countedId(unit) })
				.from(messageLabelTable)
				.crossJoin(threadMessageTable)
				.where(appliedLabelRows(query, [label.labelId])),
			this.labelFolderMail(query, [label], unit),
		).as("labelled");
		const [{ count }] = await this.db
			.select({ count: countDistinct(labelled.id) })
			.from(labelled);
		return count;
	}

	/**
	 * How many rows a search accepts, or how many conversations they belong to.
	 * It is one statement. With a text condition it joins the search index with the
	 * mail and stops one past {@link TEXT_SEARCH_COUNT_CAP}.
	 */
	private async countMatches(
		query: Omit<PageQuery, "limit" | "after" | "order"> & {
			after?: SearchPosition | null;
		},
		unit: CountUnit,
	): Promise<number> {
		if (!query.text) {
			const rowQuery = {
				...query,
				order: "desc" as const,
				after: query.after ?? null,
			};
			if (query.label) return this.countLabel(rowQuery, query.label, unit);
			const [{ count }] = await this.db
				.select({
					// The unary plus hides the column from the planner. Without it
					// SQLite reads the thread ids in order off
					// thread_message_by_thread_id, which is every row of the account.
					count:
						unit === "threads"
							? sql<number>`cast(count(distinct +${threadMessageTable.threadId}) as int)`
							: sql<number>`cast(count(*) as int)`,
				})
				.from(threadMessageTable)
				.where(
					rowsInFolders(
						rowQuery,
						query.mailboxIds
							? inArray(threadMessageTable.mailboxId, [...query.mailboxIds])
							: undefined,
					),
				);
			return count;
		}
		if (query.mailboxIds?.length === 0) return 0;
		const { db, documents } = this.search.withMail;
		// CROSS JOIN keeps the matches first, as in `matchedRows`.
		const matched = (
			unit === "threads"
				? db.selectDistinct({ id: threadMessageTable.threadId })
				: db.select({ id: threadMessageTable.threadMessageId })
		)
			.from(documents)
			.crossJoin(threadMessageTable)
			.where(
				and(
					matchedDocuments({ ...query, text: query.text }, query.after),
					eq(
						threadMessageTable.threadMessageId,
						threadMessageSearchTable.threadMessageId,
					),
					mailInScope(query),
				),
			)
			.limit(TEXT_SEARCH_COUNT_CAP + 1)
			.as("matched");
		const [{ count }] = await db
			.select({ count: sql<number>`cast(count(*) as int)` })
			.from(matched);
		return count;
	}

	async close(): Promise<void> {
		const client = (this.db as unknown as { $client?: unknown }).$client;
		if (client && typeof (client as { close?: unknown }).close === "function") {
			(client as { close: () => void }).close();
		}
	}

	async create(input: CreateThreadMessageInput): Promise<ThreadMessageItem> {
		const now = Date.now();
		const threadMessageId = deriveThreadMessageId(
			input.threadId,
			input.messageId,
		);
		const row = {
			threadMessageId,
			accountConfigId: input.accountConfigId,
			threadId: input.threadId,
			messageId: input.messageId,
			mailboxId: input.mailboxId,
			referenceOrder: input.referenceOrder,
			internalDate: input.internalDate,
			sentDate: input.sentDate,
			isRead: input.isRead,
			hasAttachment: input.hasAttachment,
			star: input.star ?? "none",
			hasStars: input.hasStars,
			isDeleted: input.isDeleted,
			category: input.category ?? "uncategorized",
			messageIdHeader: input.messageIdHeader ?? null,
			inReplyTo: input.inReplyTo ?? null,
			fromEmail: input.fromEmail ?? null,
			fromName: input.fromName ?? null,
			subject: input.subject ?? null,
			snippet: input.snippet ?? null,
			listId: input.listId ?? null,
			createdAt: now,
			updatedAt: now,
		};
		const [inserted] = await insertWhere(
			this.db,
			threadMessageTable,
			[row],
			messageExists(this.db, input.messageId),
		)
			.onConflictDoNothing()
			.returning();
		if (inserted) {
			await this.search.sync([threadMessageId]);
			return toItem(inserted);
		}

		const [existing] = await this.db
			.select()
			.from(threadMessageTable)
			.where(eq(threadMessageTable.threadMessageId, threadMessageId));
		if (!existing) throw new NotFoundError("ThreadMessage not found");
		return toItem(existing);
	}

	async get(
		accountConfigId: string,
		threadMessageId: string,
	): Promise<ThreadMessageItem>;
	async get(
		accountConfigId: string,
		threadMessageIds: string[],
	): Promise<ThreadMessageItem[]>;
	async get(
		accountConfigId: string,
		threadMessageId: string | string[],
	): Promise<ThreadMessageItem | ThreadMessageItem[]> {
		if (Array.isArray(threadMessageId)) {
			if (threadMessageId.length === 0) return [];
			const rows = await this.db
				.select()
				.from(threadMessageTable)
				.where(
					and(
						eq(threadMessageTable.accountConfigId, accountConfigId),
						inList(threadMessageTable.threadMessageId, threadMessageId),
					),
				);
			return rows.map(toItem);
		}

		const [row] = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.threadMessageId, threadMessageId),
				),
			);
		if (!row) throw new NotFoundError("ThreadMessage not found");
		return toItem(row);
	}

	async update(
		accountConfigId: string,
		threadMessageId: string,
		input: UpdateThreadMessageInput,
		_options?: {
			composites?: {
				sentDate?: number;
				mailboxId?: string;
				isRead?: boolean;
				isDeleted?: boolean;
				hasStars?: boolean;
				hasAttachment?: boolean;
			};
		},
	): Promise<ThreadMessageItem> {
		const now = Date.now();
		const set: Partial<Row> = { updatedAt: now };
		if (input.mailboxId !== undefined) set.mailboxId = input.mailboxId;
		if (input.isRead !== undefined) set.isRead = input.isRead;
		if (input.isDeleted !== undefined) set.isDeleted = input.isDeleted;
		if (input.hasAttachment !== undefined)
			set.hasAttachment = input.hasAttachment;
		if (input.hasStars !== undefined) set.hasStars = input.hasStars;
		if (input.star !== undefined) set.star = input.star;
		if (input.category !== undefined) set.category = input.category;
		if (input.subject !== undefined) set.subject = input.subject;
		if (input.listId !== undefined) set.listId = input.listId;
		if (input.fromEmail !== undefined) set.fromEmail = input.fromEmail;
		if (input.fromName !== undefined) set.fromName = input.fromName;
		if (input.snippet !== undefined) set.snippet = input.snippet;
		if (input.sentDate !== undefined) set.sentDate = input.sentDate;
		if (input.internalDate !== undefined) set.internalDate = input.internalDate;
		if (input.messageIdHeader !== undefined)
			set.messageIdHeader = input.messageIdHeader;
		if (input.inReplyTo !== undefined) set.inReplyTo = input.inReplyTo;
		if (input.referenceOrder !== undefined)
			set.referenceOrder = input.referenceOrder;

		const [row] = await this.db
			.update(threadMessageTable)
			.set(set)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.threadMessageId, threadMessageId),
				),
			)
			.returning();
		if (!row) throw new NotFoundError("ThreadMessage not found");
		if (touchesSearchIndex(input)) await this.search.sync([threadMessageId]);
		return toItem(row);
	}

	async delete(
		accountConfigId: string,
		threadMessageId: string,
	): Promise<void> {
		await this.db
			.delete(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.threadMessageId, threadMessageId),
				),
			);
		await this.search.sync([threadMessageId]);
	}

	async deleteMany(
		keys: Array<{ accountConfigId: string; threadMessageId: string }>,
	): Promise<void> {
		if (keys.length === 0) return;
		const accountConfigId = keys[0].accountConfigId;
		const ids = keys.map((k) => k.threadMessageId);
		await this.db
			.delete(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					inList(threadMessageTable.threadMessageId, ids),
				),
			);
		await this.search.sync(ids);
	}

	async listByAccount(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<ThreadMessageItem>> {
		const cursor = options?.continuationToken
			? decodeAccountCursor(options.continuationToken)
			: null;

		const rows = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					cursor
						? gt(threadMessageTable.threadMessageId, cursor.id)
						: undefined,
				),
			)
			.orderBy(asc(threadMessageTable.threadMessageId))
			.limit(options?.limit ?? 100);

		const lastRow = rows[rows.length - 1];
		const hasMore =
			options?.limit !== undefined && rows.length === options.limit;
		return {
			items: rows.map(toItem),
			continuationToken:
				hasMore && lastRow
					? encodeAccountCursor(lastRow.threadMessageId)
					: undefined,
		};
	}

	async listByDate(
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			inboxMailboxIds?: Set<string>;
			excludeDeleted?: boolean;
			search?: SearchOptions;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const search = options?.search
			? buildSearchConditions(options.search)
			: NO_SEARCH;
		const rows = await this.page({
			accountConfigId,
			mailboxIds: options?.inboxMailboxIds?.size
				? [...options.inboxMailboxIds]
				: undefined,
			text: search.text,
			label: search.label,
			sent: search.sent,
			row: [
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...search.row,
			],
			order: options?.order ?? "desc",
			after: positionOf(
				options?.continuationToken
					? decodeDateCursor(options.continuationToken)
					: null,
			),
			limit: options?.limit ?? 100,
			perFolder: true,
		});

		const lastRow = rows.at(-1);
		const hasMore =
			options?.limit !== undefined && rows.length === options.limit;
		return {
			items: rows.map(toItem),
			continuationToken:
				hasMore && lastRow
					? encodeDateCursor(lastRow.sentDate, lastRow.threadMessageId)
					: undefined,
		};
	}

	/**
	 * Cross-mailbox search for the unified listing's search mode. Same predicate
	 * builder as `searchByMailboxWindow`, with the mailbox equality swapped for
	 * the caller's scope set. Sender matches rank first, then date order. Matching runs in SQL over
	 * the whole scope, so a short page means the matches are exhausted.
	 */
	async searchByDate(
		accountConfigId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const limit = clampThreadSearchLimit(options?.limit);
		const cursor = options?.continuationToken
			? decodeSearchCursor(options.continuationToken)
			: null;
		const conditions = buildSearchConditions(search);

		const rows = await this.page({
			accountConfigId,
			mailboxIds: options?.mailboxIds?.size
				? [...options.mailboxIds]
				: undefined,
			text: conditions.text,
			label: conditions.label,
			sent: conditions.sent,
			first: senderMatch(queryTerms(search.query)),
			row: [
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...conditions.row,
			],
			order: options?.order ?? "desc",
			after: positionOf(cursor),
			limit,
		});

		const lastRow = rows.at(-1);
		return {
			items: rows.map(toItem),
			continuationToken:
				rows.length === limit && lastRow
					? encodeRankedDateCursor(
							lastRow.rank,
							lastRow.sentDate,
							lastRow.threadMessageId,
						)
					: undefined,
		};
	}

	/**
	 * Cross-mailbox narrowing for a rule back-apply. Same date keyset cursor
	 * and ordering as `listByDate`, with the terms combined under the caller's
	 * operator instead of the AND-only `SearchOptions` shape a search box needs.
	 * The terms run in SQL over the whole config, so a page is a page of
	 * narrowed rows and a rule for a sender that has been quiet for a month
	 * reaches its mail (#459).
	 */
	async listByFieldTerms(
		accountConfigId: string,
		terms: readonly ThreadMessageFieldTerm[],
		options?: {
			operator?: "and" | "or";
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			excludeDeleted?: boolean;
			mailboxIds?: readonly string[];
		} & SentDateRange,
	): Promise<ResultList<PositionedThreadMessage>> {
		const limit = clampThreadSearchLimit(options?.limit);
		const rows = await this.page({
			accountConfigId,
			mailboxIds: options?.mailboxIds,
			text: buildFieldTermCondition(terms, options?.operator ?? "and"),
			sent: options ?? {},
			row: [
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...sentDateConditions(options ?? {}),
			],
			order: options?.order ?? "desc",
			after: positionOf(
				options?.continuationToken
					? decodeDateCursor(options.continuationToken)
					: null,
			),
			limit,
		});

		return {
			items: rows.map((row) => ({
				...toItem(row),
				position: encodeDateCursor(row.sentDate, row.threadMessageId),
			})),
			continuationToken:
				rows.length === limit && rows.at(-1)
					? encodeDateCursor(
							rows[rows.length - 1].sentDate,
							rows[rows.length - 1].threadMessageId,
						)
					: undefined,
		};
	}

	/**
	 * The rows `listByFieldTerms` would list after `position`, counted by the
	 * store: exact when the terms are the whole verdict, and an upper bound for
	 * a caller that refines the rows further. A text count stops one
	 * past {@link TEXT_SEARCH_COUNT_CAP}.
	 */
	async countByFieldTerms(
		accountConfigId: string,
		terms: readonly ThreadMessageFieldTerm[],
		options: {
			operator?: "and" | "or";
			excludeDeleted?: boolean;
			mailboxIds?: readonly string[];
			position?: string;
		} & SentDateRange,
	): Promise<number> {
		return this.countMatches(
			{
				accountConfigId,
				mailboxIds: options.mailboxIds,
				text: buildFieldTermCondition(terms, options.operator ?? "and"),
				sent: options,
				row: [
					options.excludeDeleted
						? eq(threadMessageTable.isDeleted, false)
						: undefined,
					...sentDateConditions(options),
				],
				after: positionOf(
					options.position ? decodeDateCursor(options.position) : null,
				),
			},
			"rows",
		);
	}

	/**
	 * COUNT of matching CONVERSATIONS over the SAME predicate as the
	 * cross-account listings, across the caller's mailbox scope.
	 *
	 * Distinct on `threadId` because that is the unit the listing renders: a row
	 * is per mailbox, so one message reachable through a real folder and a
	 * virtual copy of it is several rows, and two matching messages of one
	 * conversation are two more. Both collapse in the list, and a count that did
	 * not collapse with them would name a different set than the rows it sits
	 * above.
	 *
	 * `hasStars` is not special-cased: the starred mode passes `starred: true` in
	 * `search`, so one method counts what any of the three modes lists.
	 */
	async countThreadsInScope(
		accountConfigId: string,
		search: SearchOptions,
		options?: {
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
		},
	): Promise<number> {
		// The unread count covers every unread mail. With text or a label the
		// matches are few, so each sender is looked up, as on a page.
		const conditions = buildSearchConditions(search, (text) =>
			search.unread && !text && !search.label
				? mutedSenderOf(accountConfigId)
				: mutedSender(),
		);
		return this.countMatches(
			{
				accountConfigId,
				mailboxIds: options?.mailboxIds?.size
					? [...options.mailboxIds]
					: undefined,
				text: conditions.text,
				label: conditions.label,
				sent: conditions.sent,
				row: [
					options?.excludeDeleted
						? eq(threadMessageTable.isDeleted, false)
						: undefined,
					...conditions.row,
				],
			},
			"threads",
		);
	}

	async countUnreadThreadsByLabel(
		accountConfigId: string,
		labels: readonly LabelScope[],
		mailboxIds: ReadonlySet<string>,
	): Promise<Map<string, number>> {
		const query: RowQuery = {
			accountConfigId,
			mailboxIds: [...mailboxIds],
			row: [eq(threadMessageTable.isDeleted, false), isRead(false)],
			order: "desc",
			after: null,
		};
		// Most labelled mail is read, and opening every row to see that is a read
		// from disk per mail. So this reads indexes alone. Both the labelled and the
		// unread mail come with their rowid, and a row that is in both lists has
		// a label and a thread. It is no join, because a Durable Object builds no index
		// for one and would walk all unread mail for each labelled message.
		// The sort has `thread_message_by_message_id` read in its own order. A
		// negative limit is no limit, and keeps SQLite from dropping the sort.
		const applied = this.db
			.select({
				messageId: messageLabelTable.messageId,
				labelId: messageLabelTable.labelId,
			})
			.from(messageLabelTable)
			.where(
				and(
					eq(messageLabelTable.accountConfigId, accountConfigId),
					inList(
						messageLabelTable.labelId,
						labels.map(({ labelId }) => labelId),
					),
				),
			)
			.orderBy(asc(messageLabelTable.messageId))
			.limit(-1)
			.as("applied");
		const row = sql<number>`${threadMessageTable}.rowid`.as("mail_row");
		const listed = unionAll(
			this.db
				.select({
					row,
					labelId: sql<string | null>`${applied.labelId}`.as("label_id"),
					threadId: sql<string | null>`null`.as("thread_id"),
				})
				.from(applied)
				.crossJoin(threadMessageTable)
				.where(eq(threadMessageTable.messageId, applied.messageId)),
			this.db
				.select({
					row,
					labelId: sql<string | null>`null`.as("label_id"),
					threadId: sql<string | null>`${threadMessageTable.threadId}`.as(
						"thread_id",
					),
				})
				.from(threadMessageTable)
				.where(
					rowsInFolders(
						query,
						inList(threadMessageTable.mailboxId, [...mailboxIds]),
					),
				),
		).as("listed");
		const met = this.db
			.select({
				labelId: sql<string>`${listed.labelId}`.as("label_id"),
				id: sql<string>`max(${listed.threadId}) over (partition by ${listed.row})`.as(
					"thread_id",
				),
			})
			.from(listed)
			.as("met");
		const labelled = unionAll(
			this.db
				.select({ labelId: met.labelId, id: met.id })
				.from(met)
				.where(and(isNotNull(met.labelId), isNotNull(met.id))),
			this.labelFolderMail(query, labels, "threads"),
		).as("labelled");
		const rows = await this.db
			.select({
				labelId: labelled.labelId,
				count: countDistinct(labelled.id),
			})
			.from(labelled)
			.groupBy(labelled.labelId);
		return new Map(rows.map(({ labelId, count }) => [labelId, count]));
	}

	async listByStarred(
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
			search?: SearchOptions;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		// Default before the has-more check, or an absent limit silently truncates
		// at the implicit cap with no continuation token.
		const limit = options?.limit ?? DEFAULT_LIST_LIMIT;
		const search = options?.search
			? buildSearchConditions(options.search)
			: NO_SEARCH;
		const rows = await this.page({
			accountConfigId,
			mailboxIds: options?.mailboxIds?.size
				? [...options.mailboxIds]
				: undefined,
			text: search.text,
			label: search.label,
			sent: search.sent,
			row: [
				eq(threadMessageTable.hasStars, true),
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...search.row,
			],
			order: options?.order ?? "desc",
			after: positionOf(
				options?.continuationToken
					? decodeDateCursor(options.continuationToken)
					: null,
			),
			limit,
		});

		return {
			items: rows.map(toItem),
			continuationToken:
				rows.length === limit && rows.at(-1)
					? encodeDateCursor(
							rows[rows.length - 1].sentDate,
							rows[rows.length - 1].threadMessageId,
						)
					: undefined,
		};
	}

	async listByThread(
		threadId: string,
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const order = options?.order ?? "asc";
		const limit = options?.limit ?? DEFAULT_LIST_LIMIT;
		const cursor = options?.continuationToken
			? decodeDateCursor(options.continuationToken)
			: null;

		const cursorCond = cursor
			? order === "asc"
				? or(
						gt(threadMessageTable.sentDate, cursor.s),
						and(
							eq(threadMessageTable.sentDate, cursor.s),
							gt(threadMessageTable.threadMessageId, cursor.id),
						),
					)
				: or(
						lt(threadMessageTable.sentDate, cursor.s),
						and(
							eq(threadMessageTable.sentDate, cursor.s),
							gt(threadMessageTable.threadMessageId, cursor.id),
						),
					)
			: undefined;

		const rows = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.threadId, threadId),
					eq(threadMessageTable.accountConfigId, accountConfigId),
					options?.excludeDeleted
						? eq(threadMessageTable.isDeleted, false)
						: undefined,
					cursorCond,
				),
			)
			.orderBy(
				order === "asc"
					? asc(threadMessageTable.sentDate)
					: desc(threadMessageTable.sentDate),
				asc(threadMessageTable.threadMessageId),
			)
			.limit(limit);

		const lastRow = rows[rows.length - 1];
		const hasMore = rows.length === limit;
		return {
			items: rows.map(toItem),
			continuationToken:
				hasMore && lastRow
					? encodeDateCursor(lastRow.sentDate, lastRow.threadMessageId)
					: undefined,
		};
	}

	async rekeyThread(
		accountConfigId: string,
		fromThreadId: string,
		toThreadId: string,
	): Promise<{ moved: number; dropped: number }> {
		if (fromThreadId === toThreadId) return { moved: 0, dropped: 0 };
		const rows = await this.db
			.select({
				threadMessageId: threadMessageTable.threadMessageId,
				messageId: threadMessageTable.messageId,
			})
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.threadId, fromThreadId),
				),
			);
		if (rows.length === 0) return { moved: 0, dropped: 0 };

		// Per row: drop it when the target row already exists, otherwise move it
		// onto the target id. The delete runs first, so the two statements never
		// both apply to one row, and a rerun finds only rows a failed run left.
		const items = rows.flatMap((row) => {
			const target = deriveThreadMessageId(toThreadId, row.messageId);
			const targetStored = exists(
				this.db
					.select({ threadMessageId: threadMessageTable.threadMessageId })
					.from(threadMessageTable)
					.where(eq(threadMessageTable.threadMessageId, target)),
			);
			const source = and(
				eq(threadMessageTable.threadMessageId, row.threadMessageId),
				eq(threadMessageTable.threadId, fromThreadId),
			);
			return [
				this.db
					.delete(threadMessageTable)
					.where(and(source, targetStored))
					.returning({ threadMessageId: threadMessageTable.threadMessageId }),
				this.db
					.update(threadMessageTable)
					.set({ threadId: toThreadId, threadMessageId: target })
					.where(and(source, not(targetStored)))
					.returning({ threadMessageId: threadMessageTable.threadMessageId }),
			];
		});
		const results = await this.batch(items);
		await this.search.sync(
			rows.flatMap((row) => [
				row.threadMessageId,
				deriveThreadMessageId(toThreadId, row.messageId),
			]),
		);
		const count = (parity: number): number =>
			results.reduce<number>(
				(total, result, index) =>
					index % 2 === parity && Array.isArray(result)
						? total + result.length
						: total,
				0,
			);
		return { moved: count(1), dropped: count(0) };
	}

	async findByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem | null> {
		const [row] = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.messageId, messageId),
				),
			)
			.limit(1);
		return row ? toItem(row) : null;
	}

	async findAllByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem[]> {
		const rows = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.messageId, messageId),
				),
			);
		return rows.map(toItem);
	}

	async getByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem> {
		const item = await this.findByMessageId(accountConfigId, messageId);
		if (!item) throw new NotFoundError("ThreadMessage not found");
		return item;
	}

	async listByMailbox(
		accountConfigId: string,
		mailboxId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			attributes?: string[];
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const order = options?.order ?? "desc";
		const cursor = options?.continuationToken
			? decodeDateCursor(options.continuationToken)
			: null;

		const rows = await this.db
			.select()
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.mailboxId, mailboxId),
					options?.excludeDeleted
						? eq(threadMessageTable.isDeleted, false)
						: undefined,
					sentDateCursorCond(order, cursor),
				),
			)
			.orderBy(
				order === "desc"
					? desc(threadMessageTable.sentDate)
					: asc(threadMessageTable.sentDate),
				asc(threadMessageTable.threadMessageId),
			)
			.limit(options?.limit ?? 100);

		const lastRow = rows[rows.length - 1];
		const hasMore =
			options?.limit !== undefined && rows.length === options.limit;
		return {
			items: rows.map(toItem),
			continuationToken:
				hasMore && lastRow
					? encodeDateCursor(lastRow.sentDate, lastRow.threadMessageId)
					: undefined,
		};
	}

	async countByThread(
		accountConfigId: string,
		threadId: string,
	): Promise<number> {
		const [{ count }] = await this.db
			.select({ count: sql<number>`cast(count(*) as int)` })
			.from(threadMessageTable)
			.where(
				and(
					eq(threadMessageTable.accountConfigId, accountConfigId),
					eq(threadMessageTable.threadId, threadId),
				),
			);
		return count;
	}

	async searchByMailbox(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			count?: number;
			continuationToken?: string;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const limit = options?.count ?? 100;
		const conditions = buildSearchConditions(search);
		const rows = await this.page({
			accountConfigId,
			mailboxIds: [mailboxId],
			text: conditions.text,
			label: conditions.label,
			sent: conditions.sent,
			row: [
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...conditions.row,
			],
			order: options?.order ?? "desc",
			after: positionOf(
				options?.continuationToken
					? decodeDateCursor(options.continuationToken)
					: null,
			),
			limit,
		});

		return {
			items: rows.map(toItem),
			continuationToken:
				rows.length === limit && rows.at(-1)
					? encodeDateCursor(
							rows[rows.length - 1].sentDate,
							rows[rows.length - 1].threadMessageId,
						)
					: undefined,
		};
	}

	/**
	 * Mailbox search for `searchThreads`. Matching (subject / from / query and
	 * the boolean filters) runs in SQL over the whole mailbox via the full-text
	 * index, ordered by sent_date with an id tiebreak. `limit` is a page size
	 * over MATCHES (clamped to THREAD_SEARCH_MAX_LIMIT); the DynamoDB name is
	 * kept for interface parity, but there is no recent-window read bound — the
	 * text is indexed, so a match anywhere in the mailbox is reachable.
	 *
	 * Cursor: the last returned row `(sentDate, threadMessageId)`. A full page
	 * yields a cursor so callers can resume.
	 */
	async searchByMailboxWindow(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			attributes?: string[];
			continuationToken?: string;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>> {
		const limit = clampThreadSearchLimit(options?.limit);
		const conditions = buildSearchConditions(search);
		const rows = await this.page({
			accountConfigId,
			mailboxIds: [mailboxId],
			text: conditions.text,
			label: conditions.label,
			sent: conditions.sent,
			row: [
				options?.excludeDeleted
					? eq(threadMessageTable.isDeleted, false)
					: undefined,
				...conditions.row,
			],
			order: options?.order ?? "desc",
			after: positionOf(
				options?.continuationToken
					? decodeDateCursor(options.continuationToken)
					: null,
			),
			limit,
		});

		return {
			items: rows.map(toItem),
			continuationToken:
				rows.length === limit && rows.at(-1)
					? encodeDateCursor(
							rows[rows.length - 1].sentDate,
							rows[rows.length - 1].threadMessageId,
						)
					: undefined,
		};
	}

	/**
	 * COUNT of matches over the SAME predicate as `searchByMailboxWindow`, over
	 * the whole mailbox. `THREAD_SEARCH_MAX_LIMIT` bounds a page of rows; a count
	 * returns no rows, so it is answered in full however many messages match.
	 */
	async countByMailbox(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			excludeDeleted?: boolean;
			order?: "asc" | "desc";
		},
	): Promise<number> {
		const conditions = buildSearchConditions(search);
		return this.countMatches(
			{
				accountConfigId,
				mailboxIds: [mailboxId],
				text: conditions.text,
				label: conditions.label,
				sent: conditions.sent,
				row: [
					options?.excludeDeleted
						? eq(threadMessageTable.isDeleted, false)
						: undefined,
					...conditions.row,
				],
			},
			"rows",
		);
	}

	async deleteAllByAccount(accountConfigId: string): Promise<number> {
		const result = await this.db
			.delete(threadMessageTable)
			.where(eq(threadMessageTable.accountConfigId, accountConfigId))
			.returning({ id: threadMessageTable.threadMessageId });
		await this.search.removeAccount(accountConfigId);
		return result.length;
	}
}
