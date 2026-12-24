import type {
	CreateThreadMessageInput,
	LabelScope,
	PositionedThreadMessage,
	ResultList,
	SearchOptions,
	SentDateRange,
	ThreadMessageFieldTerm,
	ThreadMessageItem,
	UpdateThreadMessageInput,
} from "../types.js";

/**
 * The highest count a text search gives. A number past this is not worth reading
 * more matches for. The store stops one past it, so that a caller can tell this
 * many from more. Without text a count has no limit.
 */
export const TEXT_SEARCH_COUNT_CAP = 1000;

export interface IThreadMessageRepository {
	create(input: CreateThreadMessageInput): Promise<ThreadMessageItem>;
	get(
		accountConfigId: string,
		threadMessageId: string,
	): Promise<ThreadMessageItem>;
	get(
		accountConfigId: string,
		threadMessageIds: string[],
	): Promise<ThreadMessageItem[]>;
	update(
		accountConfigId: string,
		threadMessageId: string,
		input: UpdateThreadMessageInput,
		options?: {
			composites?: {
				sentDate?: number;
				mailboxId?: string;
				isRead?: boolean;
				isDeleted?: boolean;
				hasStars?: boolean;
				hasAttachment?: boolean;
			};
		},
	): Promise<ThreadMessageItem>;
	delete(accountConfigId: string, threadMessageId: string): Promise<void>;
	deleteMany(
		keys: Array<{ accountConfigId: string; threadMessageId: string }>,
	): Promise<void>;
	listByAccount(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<ThreadMessageItem>>;
	listByDate(
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			inboxMailboxIds?: Set<string>;
			excludeDeleted?: boolean;
			/**
			 * Row criteria applied inside the query, so a page is a page of
			 * matches however rare the criterion is. Filtering the rows a page
			 * returned instead is what makes a listing look empty whenever the
			 * matching mail sits below the newest page (#308).
			 */
			search?: SearchOptions;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	/**
	 * Search rows for a config across every mailbox in `mailboxIds` — the
	 * cross-account, cross-folder counterpart of `searchByMailbox`. A row whose
	 * From matches any `query` term ranks above one that only mentions the
	 * terms, and each tier runs in date order.
	 *
	 * The caller supplies the mailbox scope, so a search reaching Archive, Sent, Spam and
	 * custom folders is a matter of which set is passed. An empty or absent
	 * `mailboxIds` means no narrowing (every mailbox of the config), which is why
	 * handlers pass an explicitly built set rather than relying on the default.
	 *
	 * Matching follows `searchByMailbox`: `query` splits on whitespace and every
	 * term must match subject OR From, case-insensitively. `limit` is a page size
	 * over MATCHES, clamped server-side, so a short page means the matches ran
	 * out — never that a read window was exhausted.
	 *
	 * Rows are per mailbox, not per conversation: the same mail filed in two
	 * folders is two rows sharing a `threadId`.
	 */
	searchByDate(
		accountConfigId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	/**
	 * Rows of a config whose sender, subject or `List-Id` column matches a set
	 * of substring terms, newest first, across every mailbox — the store-side
	 * narrowing a rule back-apply reads with.
	 *
	 * The terms are evaluated in the query, so `limit` is a page size over
	 * MATCHES and the scan reaches the whole config however old the matching
	 * mail is. Paging a date-ordered listing and filtering the rows it returned
	 * is what makes a rule for a quiet sender report a handful of matches on a
	 * mailbox holding thousands (#459).
	 *
	 * `operator` combines the terms — `"and"` requires every one, `"or"` any.
	 * An empty `terms` narrows nothing under either operator: the whole config,
	 * newest first.
	 *
	 * A term an implementation cannot evaluate faithfully is IGNORED, never
	 * approximated: the result may be wider than the terms asked for and never
	 * narrower, so the caller's own matcher stays the judge.
	 *
	 * Matching follows `searchByMailbox`: accent- and case-insensitive
	 * substring over the same folded columns.
	 *
	 * Rows are per mailbox, not per conversation: the same mail filed in two
	 * folders is two rows sharing a `threadId`. `mailboxIds` narrows the rows
	 * to those folders; omitting it reads every mailbox.
	 *
	 * Each row carries its `position`: a continuation token that resumes the
	 * listing right after that row.
	 */
	listByFieldTerms(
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
	): Promise<ResultList<PositionedThreadMessage>>;
	/**
	 * How many rows the newest-first `listByFieldTerms` lists after
	 * `position` (every row without one). Exact when the terms are the whole
	 * verdict; an upper bound for a caller that refines the rows further.
	 */
	countByFieldTerms(
		accountConfigId: string,
		terms: readonly ThreadMessageFieldTerm[],
		options: {
			operator?: "and" | "or";
			excludeDeleted?: boolean;
			mailboxIds?: readonly string[];
			position?: string;
		} & SentDateRange,
	): Promise<number>;
	/**
	 * List starred rows for a config, newest first, across every mailbox.
	 *
	 * Backed by the `byStarred` index (pk = accountConfigId, sk = hasStars +
	 * sentDate). Starredness is read from `hasStars` — the boolean of record —
	 * never from the presentation-only `star` colour. `mailboxIds` narrows the
	 * result to a caller-supplied set (used to drop muted mailboxes and the
	 * folders a star never surfaces from); omitting it returns every mailbox.
	 *
	 * Rows are per mailbox, not per conversation: the same mail filed in two
	 * folders is two rows sharing a `threadId`. Callers that render one row per
	 * conversation must collapse by `threadId` across the pages they have
	 * accumulated — this cannot be done inside a single page.
	 */
	listByStarred(
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
			/** Row criteria applied inside the query; see `listByDate`. */
			search?: SearchOptions;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	/**
	 * COUNT of matching CONVERSATIONS over the same predicate and the same
	 * mailbox scope the three cross-account listing modes read with — the scoped
	 * counterpart of `countByMailbox`.
	 *
	 * A page size bounds the rows a response carries and has no bearing on how
	 * much matches, so a count returns no rows and is answered in full — except
	 * that a count with search text stops one past `TEXT_SEARCH_COUNT_CAP`.
	 *
	 * Distinct on `threadId`, unlike `countByMailbox`, because the cross-account
	 * listing is collapsed by thread before it is rendered: a row is per mailbox,
	 * so one message reachable through a real folder and a virtual copy of it is
	 * several rows, and two matching messages of one conversation are two more.
	 */
	countThreadsInScope(
		accountConfigId: string,
		search: SearchOptions,
		options?: {
			mailboxIds?: Set<string>;
			excludeDeleted?: boolean;
		},
	): Promise<number>;
	/**
	 * The unread conversations of each label within `mailboxIds`, in one read:
	 * for every label the number `countThreadsInScope` answers with
	 * `unread: true` and deleted mail left out. A label with none is absent.
	 */
	countUnreadThreadsByLabel(
		accountConfigId: string,
		labels: readonly LabelScope[],
		mailboxIds: ReadonlySet<string>,
	): Promise<Map<string, number>>;
	/**
	 * Every message of a thread, across all mailboxes of the account. A
	 * conversation spans INBOX, Sent and any folder its messages were filed
	 * in, so this listing is deliberately not scoped to a mailbox (#46).
	 *
	 * Ordered by `sentDate` with `threadMessageId` breaking ties, ascending
	 * unless `order` says otherwise — a conversation reads in the order it
	 * happened (#81). Every implementation sorts in the query, so the order
	 * holds across pages and not merely within one page.
	 */
	listByThread(
		threadId: string,
		accountConfigId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	findByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem | null>;
	findAllByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem[]>;
	rekeyThread(
		accountConfigId: string,
		fromThreadId: string,
		toThreadId: string,
	): Promise<{ moved: number; dropped: number }>;
	getByMessageId(
		accountConfigId: string,
		messageId: string,
	): Promise<ThreadMessageItem>;
	listByMailbox(
		accountConfigId: string,
		mailboxId: string,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			attributes?: string[];
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	countByThread(accountConfigId: string, threadId: string): Promise<number>;
	searchByMailbox(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			count?: number;
			continuationToken?: string;
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	searchByMailboxWindow(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			order?: "asc" | "desc";
			limit?: number;
			continuationToken?: string;
			attributes?: string[];
			excludeDeleted?: boolean;
		},
	): Promise<ResultList<ThreadMessageItem>>;
	/**
	 * COUNT of matching MESSAGES in one mailbox, under the same predicate
	 * `searchByMailboxWindow` reads with — the per-mailbox counterpart of
	 * `countThreadsInScope`, and not distinct on `threadId` because the listing
	 * it answers for renders a row per message.
	 *
	 * The number is over the whole mailbox. No page size bounds it and no cursor
	 * narrows it, so it does not shrink as the caller pages and does not change
	 * when the page size does (#305). A count with search text stops
	 * one past `TEXT_SEARCH_COUNT_CAP`, as `countThreadsInScope` does.
	 */
	countByMailbox(
		accountConfigId: string,
		mailboxId: string,
		search: SearchOptions,
		options?: {
			excludeDeleted?: boolean;
			order?: "asc" | "desc";
		},
	): Promise<number>;
	listAllByAccount(accountConfigId: string): Promise<ThreadMessageItem[]>;
	deleteAllByAccount(accountConfigId: string): Promise<number>;
}
