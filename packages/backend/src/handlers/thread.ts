import type {
	MessageCategory,
	SenderTrust,
	ThreadSearchResponse,
} from "@remit/api-openapi-types";
import type { ResultList, ThreadMessageItem } from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { isValidMessageId } from "@remit/data-ports/id";
import type { Context } from "openapi-backend";
import {
	type EnrichClient,
	enrichThreadRows,
} from "../derive/enrichThreadRows.js";
import type {
	HandlerContext,
	OperationHandler,
	ThreadDetailOperationIds,
	ThreadOperationIds,
} from "../types.js";
import { countOf } from "./unified-threads.js";

const DEFAULT_THREADS_PAGE_SIZE = 50;
const THREAD_MESSAGES_PAGE_SIZE = 100;

// Project to fields used by ListThreadsResponse — keep in sync with handler mapping.
// Includes ThreadMessage table key fields (accountConfigId, threadMessageId) and
// the lsi2 index components (mailboxId, sentDate) so ElectroDB can materialize
// entities and pagination cursors from projected reads. accountConfigId +
// fromEmail are required at read time to derive the From Address row for
// senderTrust enrichment (see enrichThreadRows).
const THREAD_LIST_ATTRIBUTES: ReadonlyArray<keyof ThreadMessageItem> = [
	"threadMessageId",
	"threadId",
	"messageId",
	"accountConfigId",
	"mailboxId",
	"fromEmail",
	"fromName",
	"subject",
	"sentDate",
	"isRead",
	"hasAttachment",
	"star",
	"hasStars",
	"isDeleted",
	"snippet",
	"category",
	"createdAt",
	"updatedAt",
];

/**
 * Build the `listByMailbox` options for the thread list handler.
 *
 * Exposed as a pure helper so the `excludeDeleted: true` default — which is
 * the entire point of the #212 fix on the handler side — is testable without
 * standing up DynamoDB. The defaults must stay opt-out from the user (a
 * future Trash / All-Mail view can flip the flag) and opt-in at the
 * service layer.
 */
export const buildListThreadsOptions = (query: {
	continuationToken?: string;
	order?: "asc" | "desc";
}) => ({
	order: query.order ?? ("desc" as const),
	continuationToken: query.continuationToken,
	limit: DEFAULT_THREADS_PAGE_SIZE,
	attributes: [...THREAD_LIST_ATTRIBUTES],
	excludeDeleted: true,
});

/**
 * Build the `searchByMailboxWindow` options for the thread search handler.
 * Same #212 `excludeDeleted` default as `buildListThreadsOptions`. The caller's
 * `limit` is forwarded raw and clamped server-side (THREAD_SEARCH_MAX_LIMIT).
 */
export const buildSearchThreadsOptions = (query: {
	continuationToken?: string;
	order?: "asc" | "desc";
	limit?: number;
}) => ({
	order: query.order ?? ("desc" as const),
	continuationToken: query.continuationToken,
	limit: query.limit,
	attributes: [...THREAD_LIST_ATTRIBUTES],
	excludeDeleted: true,
});

const toArray = <T>(value: T | T[] | undefined): T[] | undefined => {
	if (value === undefined) return undefined;
	return Array.isArray(value) ? value : [value];
};

type WindowOptions = {
	order?: "asc" | "desc";
	limit?: number;
	continuationToken?: string;
	attributes?: Array<keyof ThreadMessageItem>;
	excludeDeleted?: boolean;
};

type ThreadSearch = {
	query?: string;
	subject?: string;
	from?: string;
	unread?: boolean;
	starred?: boolean;
	attachments?: boolean;
	category?: MessageCategory[];
	senderTrust?: SenderTrust[];
	dkimMismatch?: boolean;
};

/**
 * Minimal client surface `executeThreadSearch` needs. Declared structurally
 * (like `EnrichClient`) so the orchestration — index/window read, count, and
 * the off-row enrich/filter — is testable with an in-memory fake.
 */
export interface ThreadSearchClient extends EnrichClient {
	threadMessage: {
		searchByMailboxWindow(
			accountConfigId: string,
			mailboxId: string,
			search: ThreadSearch,
			options?: WindowOptions,
		): Promise<ResultList<ThreadMessageItem>>;
		countByMailbox(
			accountConfigId: string,
			mailboxId: string,
			search: ThreadSearch,
			options?: {
				excludeDeleted?: boolean;
				order?: "asc" | "desc";
			},
		): Promise<number>;
	};
}

export type ThreadSearchParams = {
	continuationToken?: string;
	order?: "asc" | "desc";
	query?: string;
	subject?: string;
	from?: string;
	unread?: boolean;
	starred?: boolean;
	attachments?: boolean;
	senderTrust?: SenderTrust[];
	category?: MessageCategory[];
	dkimMismatch?: boolean;
	count?: boolean;
	results?: boolean;
	limit?: number;
};

/**
 * Run a per-mailbox thread search: select the index/window read and optionally
 * count. The `results` toggle omits `items` (count-only) and `count` adds the
 * match count.
 *
 * `count` names the whole match, never the page: a page size bounds the rows a
 * response carries and has no bearing on how many messages match (#509).
 */
export const executeThreadSearch = async (
	client: ThreadSearchClient,
	accountConfigId: string,
	mailboxId: string,
	params: ThreadSearchParams,
	publicOrigin: string,
): Promise<ThreadSearchResponse> => {
	const search = {
		query: params.query,
		subject: params.subject,
		from: params.from,
		unread: params.unread,
		starred: params.starred,
		attachments: params.attachments,
		category: params.category,
		senderTrust: params.senderTrust,
		dkimMismatch: params.dkimMismatch,
	};
	const wantCount = params.count === true;
	const wantResults = params.results !== false;
	const options = buildSearchThreadsOptions({
		continuationToken: params.continuationToken,
		order: params.order,
		limit: params.limit,
	});

	const response: ThreadSearchResponse = {};

	if (wantResults) {
		const window = await client.threadMessage.searchByMailboxWindow(
			accountConfigId,
			mailboxId,
			search,
			options,
		);
		response.items = await enrichThreadRows(
			window.items,
			client,
			accountConfigId,
			publicOrigin,
		);
		response.continuationToken = window.continuationToken;
	}

	if (wantCount) {
		const count = await client.threadMessage.countByMailbox(
			accountConfigId,
			mailboxId,
			search,
			{ excludeDeleted: true, order: params.order },
		);
		Object.assign(
			response,
			countOf({ ...params, searchText: params.query }, count),
		);
	}

	return response;
};

/**
 * Build the `listByThread` options for the thread-messages handler. Same
 * #212 default as the listing handlers — a soft-deleted message inside a
 * conversation should not surface in the conversation pane either.
 *
 * A conversation is never scoped to one mailbox: the user's own replies live
 * in Sent, filed messages live in their folder, and all of them belong to the
 * same thread (#46).
 *
 * The default order is `asc`: a conversation is read in the order it happened,
 * so a reply follows the message it answers (#81). The ordering is the query's,
 * not the handler's — `listByThread` sorts on sentDate with `threadMessageId`
 * breaking ties, so it holds across pages rather than within one response.
 */
export const buildListThreadMessagesOptions = (query: {
	continuationToken?: string;
	order?: "asc" | "desc";
}) => ({
	order: query.order ?? ("asc" as const),
	continuationToken: query.continuationToken,
	// Without one the read stops at a hundred and gives no token for the rest.
	limit: THREAD_MESSAGES_PAGE_SIZE,
	excludeDeleted: true,
});

const sameMailKey = (
	row: Pick<ThreadMessageItem, "messageIdHeader" | "sentDate">,
): string | undefined =>
	row.messageIdHeader !== undefined && isValidMessageId(row.messageIdHeader)
		? `${row.sentDate} ${row.messageIdHeader.trim()}`
		: undefined;

/**
 * Collapse rows that are the same piece of mail to one entry.
 *
 * A mail has a row per folder that holds it — a copy, a mail filed twice, a mail
 * you sent to yourself — and reading the whole thread rather than one mailbox of
 * it (#46) makes them all visible at once. Two entries for one message is never
 * what a conversation should show.
 *
 * One mail is one Message-ID and one Date. Two different mails can share a
 * Message-ID, and both are shown; a mailing list that sends a mail back with a
 * changed subject keeps the Date, and that shows once.
 *
 * The oldest row wins, so the original outlives the copy, with `threadMessageId`
 * breaking ties. Both are independent of sort order, so `asc` and `desc` keep
 * the same message rather than each keeping a different copy of it.
 *
 * A row without a usable `messageIdHeader` is never merged: a Date alone does
 * not make two rows one mail.
 */
export const dedupeThreadMessages = <
	T extends Pick<
		ThreadMessageItem,
		"threadMessageId" | "messageIdHeader" | "sentDate" | "createdAt"
	>,
>(
	rows: T[],
): T[] => {
	const winners = new Map<string, T>();

	for (const row of rows) {
		const key = sameMailKey(row);
		if (key === undefined) continue;
		const held = winners.get(key);
		if (
			!held ||
			row.createdAt < held.createdAt ||
			(row.createdAt === held.createdAt &&
				row.threadMessageId < held.threadMessageId)
		) {
			winners.set(key, row);
		}
	}

	return rows.filter((row) => {
		const key = sameMailKey(row);
		return key === undefined || winners.get(key) === row;
	});
};

export const ThreadOperations: Record<
	ThreadOperationIds,
	OperationHandler<ThreadOperationIds>
> = {
	ThreadOperations_listThreads: async (
		context: Context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { mailboxId } = context.request.params as { mailboxId: string };
		const { continuationToken, order } = context.request.query as {
			continuationToken?: string;
			order?: "asc" | "desc";
		};

		const client = ctx.client;
		const result = await client.threadMessage.listByMailbox(
			accountConfigId,
			mailboxId,
			buildListThreadsOptions({ continuationToken, order }),
		);

		const items = await enrichThreadRows(
			result.items,
			client,
			accountConfigId,
			ctx.config.publicOrigin,
		);

		return {
			items,
			continuationToken: result.continuationToken,
		};
	},

	ThreadOperations_searchThreads: async (
		context: Context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { mailboxId } = context.request.params as { mailboxId: string };
		const raw = context.request.query as {
			continuationToken?: string;
			order?: "asc" | "desc";
			query?: string;
			subject?: string;
			from?: string;
			unread?: boolean;
			starred?: boolean;
			attachments?: boolean;
			senderTrust?: SenderTrust | SenderTrust[];
			category?: MessageCategory | MessageCategory[];
			dkimMismatch?: boolean;
			count?: boolean;
			results?: boolean;
			limit?: number;
		};

		return executeThreadSearch(
			ctx.client,
			accountConfigId,
			mailboxId,
			{
				...raw,
				senderTrust: toArray(raw.senderTrust),
				category: toArray(raw.category),
			},
			ctx.config.publicOrigin,
		);
	},
};

export const ThreadDetailOperations: Record<
	ThreadDetailOperationIds,
	OperationHandler<ThreadDetailOperationIds>
> = {
	ThreadDetailOperations_listThreadMessages: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { threadId } = context.request.params as { threadId: string };
		const { continuationToken, order } = context.request.query as {
			continuationToken?: string;
			order?: "asc" | "desc";
		};

		const client = ctx.client;
		const result = await client.threadMessage.listByThread(
			threadId,
			accountConfigId,
			buildListThreadMessagesOptions({ continuationToken, order }),
		);

		// Defense-in-depth: the query is already scoped to accountConfigId; assert
		// no foreign row slips into the response. `read`-class → 404, no existence
		// leak, consistent with the mailbox/message guards.
		for (const row of result.items) {
			if (row.accountConfigId !== accountConfigId) {
				throw new NotFoundError(`Thread not found: ${threadId}`);
			}
		}

		const items = await enrichThreadRows(
			dedupeThreadMessages(result.items),
			client,
			accountConfigId,
			ctx.config.publicOrigin,
		);

		return {
			items,
			continuationToken: result.continuationToken,
		};
	},
};
