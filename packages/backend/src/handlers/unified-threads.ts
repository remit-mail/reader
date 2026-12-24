import type {
	MessageCategory,
	ThreadSearchResponse,
} from "@remit/api-openapi-types";
import type {
	AccountItem,
	AccountSettingItem,
	IAccountSettingRepository,
	ILabelMailboxRepository,
	LabelScope,
	MailboxItem,
	MailboxSummary,
	ResultList,
	SearchOptions,
	SentDateRange,
	ThreadMessageItem,
} from "@remit/data-ports";
import { TEXT_SEARCH_COUNT_CAP } from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import { AccountService, MailboxSpecialUse } from "@remit/domain-enums";
import { sentDateRange } from "@remit/mailbox-service";
import type { Context } from "openapi-backend";
import pMap from "p-map";
import {
	type EnrichClient,
	enrichThreadRows,
} from "../derive/enrichThreadRows.js";
import { unwrap } from "../service/refusal.js";
import { startRead } from "../service/start-read.js";
import type {
	HandlerContext,
	OperationHandler,
	UnifiedThreadOperationIds,
} from "../types.js";
import {
	groupAccountOverrides,
	groupMailboxOverrides,
} from "./account-overrides.js";

const DEFAULT_UNIFIED_THREADS_PAGE_SIZE = 50;
const MAILBOX_LIST_CONCURRENCY = 5;

/**
 * Minimal client surface for inbox discovery. Structurally satisfied by
 * RemitClient; narrowed so unit tests can pass an in-memory fake without
 * standing up DynamoDB.
 */
export interface InboxMapClient {
	account: {
		listMailSourcesByAccountConfig(
			accountConfigId: string,
		): Promise<AccountItem[]>;
	};
	mailbox: {
		listAllByAccount(accountId: string): Promise<MailboxItem[]>;
	};
	accountSetting: Pick<IAccountSettingRepository, "listByAccountConfig">;
}

/**
 * Special-use folders a star never surfaces from.
 *
 * `Junk` and `Trash` match what Gmail and Fastmail do — a star on mail the user
 * already threw away or that was classed as spam is not something the starred
 * view should resurface. `All` is Gmail's All Mail: a second copy of everything
 * already reachable through its own folder, and on a backend that keys a row by
 * its mailbox the copy is a distinct row carrying the same server-side
 * \Flagged, so including it would render every starred Gmail message twice.
 */
const STARRED_EXCLUDED_SPECIAL_USE: readonly string[] = [
	MailboxSpecialUse.All,
	MailboxSpecialUse.Junk,
	MailboxSpecialUse.Trash,
];

const isExcludedFromStarred = (mailbox: MailboxSummary): boolean =>
	mailbox.specialUse?.some((use) =>
		STARRED_EXCLUDED_SPECIAL_USE.includes(use),
	) === true;

/**
 * The only folder the unscoped search never reaches: `Trash` holds mail the
 * user discarded, the same judgement `excludeDeleted` already applies to
 * soft-deleted rows.
 *
 * Everything else is in scope, and the rule is stated as a complement on
 * purpose — enumerating the folders a search DOES reach is what left Drafts out
 * of every description of it while it was in scope all along. `Junk` is in:
 * an unscoped search exists to reach the folders the user did not think to look
 * in, and misfiled mail in Spam is the case that matters most.
 *
 * Gmail's virtual folders (All Mail, Starred, Important) are in scope too, and
 * deliberately so. They hold a second copy of mail that also lives in a real
 * folder, which on a per-mailbox-row backend multiplies results — but a row
 * here is keyed by `(threadId, messageId)`, both mailbox-independent, so the
 * copies collapse into ONE row whose `mailboxId` is whichever mailbox synced it
 * first (message-sync calls this a "residual cross-mailbox collision"). Barring
 * those mailboxes therefore does not remove a duplicate, it removes the only
 * row a message has whenever a virtual folder won that race — mail that exists
 * and cannot be found. Duplicates are handled where they are safe to handle,
 * by `dedupeByMessageId` below.
 */
const SEARCH_EXCLUDED_SPECIAL_USE: readonly string[] = [
	MailboxSpecialUse.Trash,
];

const isExcludedFromSearch = (mailbox: MailboxSummary): boolean =>
	mailbox.specialUse?.some((use) =>
		SEARCH_EXCLUDED_SPECIAL_USE.includes(use),
	) === true ||
	// `specialUse` is absent on servers that do not advertise it and on accounts
	// synced before it was recorded, so the well-known path is matched too.
	// Whole path, never a prefix — a user's own `Trash talk` folder is real mail.
	mailbox.fullPath.toLowerCase() === "[gmail]/trash";

/**
 * Whether an account or a mailbox is muted. Mute flags live in per-target
 * AccountSetting rows (RFC 032). A target is muted only when its MutedFlag
 * exists and `value === true`.
 */
const mutedTargets = (
	settings: AccountSettingItem[],
): ((targetId: string) => boolean) => {
	const accounts = groupAccountOverrides(settings);
	const mailboxes = groupMailboxOverrides(settings);
	return (targetId) =>
		(accounts.get(targetId) ?? mailboxes.get(targetId))?.muted?.value === true;
};

/**
 * The folders a search and a label reach, out of every folder of the config:
 * the `searchMailboxIds` of {@link inboxMailboxMapOf}.
 */
export const searchableMailboxIds = (
	mailboxes: readonly MailboxSummary[],
	settings: AccountSettingItem[],
): Set<string> => {
	const isMuted = mutedTargets(settings);
	return new Set(
		mailboxes
			.filter(
				(mailbox) =>
					!isMuted(mailbox.accountId) &&
					!isMuted(mailbox.mailboxId) &&
					!isExcludedFromSearch(mailbox),
			)
			.map((mailbox) => mailbox.mailboxId),
	);
};

/** What the scope of a listing is made of. */
export interface MailSources {
	accounts: readonly Pick<AccountItem, "accountId" | "syncedServices">[];
	settings: AccountSettingItem[];
	mailboxes: readonly MailboxSummary[];
}

const readMailSources = async (
	accountConfigId: string,
	client: InboxMapClient,
	withMuted: boolean,
): Promise<MailSources> => {
	const [accounts, settings] = await Promise.all([
		client.account.listMailSourcesByAccountConfig(accountConfigId),
		client.accountSetting.listByAccountConfig(accountConfigId),
	]);
	const isMuted = mutedTargets(settings);
	const mailboxes = await pMap(
		accounts.filter(({ accountId }) => withMuted || !isMuted(accountId)),
		({ accountId }) => client.mailbox.listAllByAccount(accountId),
		{ concurrency: MAILBOX_LIST_CONCURRENCY },
	);
	return { accounts, settings, mailboxes: mailboxes.flat() };
};

/**
 * Build the read scope for the unified listing: a mailboxId→accountId map over
 * every non-muted mailbox of every non-muted account in a given
 * accountConfigId, plus three id sets — `inboxMailboxIds` (top-level INBOX
 * only, the unified inbox scope), `starredMailboxIds` (every folder a star may
 * surface from, see `STARRED_EXCLUDED_SPECIAL_USE`) and `searchMailboxIds`
 * (every folder the unscoped search reaches, see
 * `SEARCH_EXCLUDED_SPECIAL_USE`). The map covers all mailboxes, excluded ones
 * included, so any row still resolves its accountId.
 *
 * INBOX is identified by exact match `fullPath.toUpperCase() === "INBOX"` —
 * MailboxSpecialUse has no Inbox value per RFC 6154. This is the same rule
 * sync-mailboxes.ts uses for INBOX-first sync ordering. By design this matches
 * only the top-level INBOX per account: namespaced sub-paths (`INBOX/Receipts`)
 * and non-English server primaries are excluded from the unified view, so the
 * product contract is "unified inbox = each account's primary INBOX, not
 * sub-folders" — consistent with sync-mailboxes.
 *
 * An account that does not sync mail is excluded, whatever folders it still
 * holds.
 *
 * Muted accounts and muted mailboxes are excluded so the unified thread
 * listing respects the mute flags from #437 (#433). The mute flags now live in
 * per-target AccountSetting rows (RFC 032), loaded once for the whole config and
 * keyed by accountId/mailboxId; a target counts as muted only when its MutedFlag
 * exists AND `value === true`.
 *
 * NOTE (read cost / mute drift): the fan-out behind `readMailSources` (one listMailSourcesByAccountConfig + N
 * per-account mailbox listings) runs on *every* page request and is not cached
 * across a pagination session. Acceptable for v1 — mailbox lists are small —
 * but it means the inbox/mute filter set is rebuilt per page from live state,
 * so muting/unmuting a mailbox mid-pagination changes which rows match on
 * subsequent pages (the cursor is an opaque byDate position; mute changes take
 * effect on the next page, never retroactively). Memoizing the map within a
 * session (or threading it through the continuationToken) is a natural
 * follow-up — tracked alongside the stored-isInbox index work in issue #443.
 */
export const inboxMailboxMapOf = ({
	accounts,
	settings,
	mailboxes,
}: MailSources) => {
	const isMuted = mutedTargets(settings);
	const activeAccountIds = new Set(
		accounts
			.filter(
				({ accountId, syncedServices }) =>
					syncedServices.includes(AccountService.Mail) && !isMuted(accountId),
			)
			.map(({ accountId }) => accountId),
	);
	const listed = mailboxes.filter(({ accountId }) =>
		activeAccountIds.has(accountId),
	);

	const mailboxIdToAccountId = new Map<string, string>();
	const inboxMailboxIds = new Set<string>();
	const starredMailboxIds = new Set<string>();
	const searchMailboxIds = searchableMailboxIds(listed, settings);
	const virtualCopyMailboxIds = new Set<string>();

	const activeMailboxes = listed.filter(
		(mailbox) => !isMuted(mailbox.mailboxId),
	);

	for (const mailbox of activeMailboxes) {
		mailboxIdToAccountId.set(mailbox.mailboxId, mailbox.accountId);
		if (!isExcludedFromStarred(mailbox)) {
			starredMailboxIds.add(mailbox.mailboxId);
		}
		if (isVirtualCopyMailbox(mailbox)) {
			virtualCopyMailboxIds.add(mailbox.mailboxId);
		}
		if (mailbox.fullPath.toUpperCase() === "INBOX") {
			inboxMailboxIds.add(mailbox.mailboxId);
		}
	}

	return {
		mailboxIdToAccountId,
		inboxMailboxIds,
		starredMailboxIds,
		searchMailboxIds,
		virtualCopyMailboxIds,
	};
};

/**
 * Build listByDate options for the unified thread listing.
 *
 * Exposed as a pure helper (same pattern as `buildListThreadsOptions` in
 * thread.ts) so the defaults — `order: "desc"`, default page size, and the
 * non-negotiable `excludeDeleted: true` (#212) — are testable without
 * standing up DynamoDB.
 */
export const buildListAllThreadsOptions = (
	query: {
		continuationToken?: string;
		order?: "asc" | "desc";
		limit?: number;
	},
	inboxMailboxIds: Set<string>,
	search?: SearchOptions,
) => ({
	order: query.order ?? ("desc" as const),
	continuationToken: query.continuationToken,
	limit: query.limit ?? DEFAULT_UNIFIED_THREADS_PAGE_SIZE,
	inboxMailboxIds,
	excludeDeleted: true,
	search,
});

/**
 * Build listByStarred options for the starred (`starred=true`) listing.
 *
 * A star marks the mail, not its placement, so the INBOX narrowing does not
 * apply: the scope is every non-muted mailbox except the ones a star never
 * surfaces from. Same defaults as the unified listing otherwise.
 */
export const buildListStarredThreadsOptions = (
	query: {
		continuationToken?: string;
		order?: "asc" | "desc";
		limit?: number;
	},
	starredMailboxIds: Set<string>,
	search?: SearchOptions,
) => ({
	order: query.order ?? ("desc" as const),
	continuationToken: query.continuationToken,
	limit: query.limit ?? DEFAULT_UNIFIED_THREADS_PAGE_SIZE,
	mailboxIds: starredMailboxIds,
	excludeDeleted: true,
	search,
});

/**
 * Build searchByDate options for the search mode (`query=<text>`).
 *
 * The scope is the caller-built set: every non-muted mailbox minus the folders
 * a search never reaches, or the starred scope when `starred=true` narrows it
 * further. Same defaults as the unified listing; `limit` is a page size over
 * matches and is clamped by the repository.
 */
export const buildSearchAllThreadsOptions = (
	query: {
		continuationToken?: string;
		order?: "asc" | "desc";
		limit?: number;
	},
	mailboxIds: Set<string>,
) => ({
	order: query.order ?? ("desc" as const),
	continuationToken: query.continuationToken,
	limit: query.limit ?? DEFAULT_UNIFIED_THREADS_PAGE_SIZE,
	mailboxIds,
	excludeDeleted: true,
});

/**
 * Collapse rows that are the same piece of mail seen through more than one
 * folder, keeping the copy in a real folder over the one in a virtual folder.
 *
 * A backend that keys a row by its mailbox returns one row per copy, so a
 * starred, Important Gmail inbox message arrives four times and crowds genuine
 * matches off the page. Dropping the extras here rather than barring the
 * virtual folders from the scope is what keeps the message reachable when the
 * ONLY row it has sits in one of them.
 *
 * Preference matters: a real folder is where the user filed the mail, so its
 * row is the one whose `mailboxId` should open. Ties keep the first row seen,
 * which is the newest given the caller's ordering.
 *
 * Scope: within a page. A duplicate split across a page boundary survives, the
 * same caveat the endpoint already documents for collapsing by `threadId`.
 */
export const dedupeByMessageId = <T extends { messageId: string }>(
	rows: readonly T[],
	isVirtualCopy: (row: T) => boolean,
): T[] => {
	const chosen = new Map<string, T>();
	for (const row of rows) {
		const existing = chosen.get(row.messageId);
		if (!existing) {
			chosen.set(row.messageId, row);
			continue;
		}
		if (isVirtualCopy(existing) && !isVirtualCopy(row)) {
			chosen.set(row.messageId, row);
		}
	}
	return [...chosen.values()];
};

/**
 * The row criteria the listing carries, whichever mode answers it.
 *
 * `category`, `unread` and `attachments` are columns on the ThreadMessage row,
 * so each is a predicate inside the query. Filtering the rows a page returned
 * instead is the defect this replaces: a category whose mail sits below the
 * newest page rendered an empty list however much of it the collection held
 * (#308). `starred` and `query` are in here too so one `SearchOptions` says
 * what the whole request narrows by, which is what lets the count run the same
 * predicate as the listing.
 *
 * `from` and `subject` name one field each, which `query` cannot — it matches
 * both at once, so neither token could be asked for on its own and both were
 * applied over the loaded pages instead (#1128). `muted` is the one criterion
 * that is not a column at all: it is read from the sender's address, and it is
 * here because a caller that hides muted mail has to be able to count what it
 * renders (#1137).
 */
export const buildUnifiedThreadSearch = (params: {
	starredOnly: boolean;
	searchText?: string;
	from?: string;
	subject?: string;
	category?: MessageCategory[];
	unread?: boolean;
	attachments?: boolean;
	muted?: boolean;
	sent?: SentDateRange;
}): SearchOptions => ({
	...params.sent,
	...(params.searchText ? { query: params.searchText } : {}),
	...(params.from ? { from: params.from } : {}),
	...(params.subject ? { subject: params.subject } : {}),
	...(params.starredOnly ? { starred: true } : {}),
	...(params.category?.length ? { category: params.category } : {}),
	...(params.unread !== undefined ? { unread: params.unread } : {}),
	...(params.attachments !== undefined
		? { attachments: params.attachments }
		: {}),
	...(params.muted !== undefined ? { muted: params.muted } : {}),
});

/**
 * Narrow a mailbox scope to one account's mailboxes.
 *
 * The account pill used to narrow the rows a page returned, which took the
 * number off every section header: a count over every account is not the size
 * of a list showing one, so the brief withheld it rather than overstate (#1136).
 * The scope is where the answer belongs — the listing, the search and the count
 * all read it, so all three agree.
 *
 * An account with no mailboxes in the map — one that is muted, or one belonging
 * to another config — narrows to the empty set, which matches nothing. That is
 * the honest answer: the caller asked for an account this config does not read.
 */
export const scopeToAccount = (
	mailboxIds: Set<string>,
	mailboxIdToAccountId: Map<string, string>,
	accountId: string | undefined,
): Set<string> => {
	if (accountId === undefined) return mailboxIds;
	return new Set(
		[...mailboxIds].filter(
			(mailboxId) => mailboxIdToAccountId.get(mailboxId) === accountId,
		),
	);
};

/**
 * Narrow a mailbox scope to one folder.
 *
 * Intersects rather than replaces: a folder the mode's own scope does not hold —
 * Trash, a muted folder, one of a muted account, one of another account when
 * `accountId` narrowed first — leaves the empty set and matches nothing. A
 * caller asking what one folder holds of a search must not be handed a folder
 * the search itself does not reach.
 *
 * This is what makes a per-folder count of a cross-account search exact. The
 * spam offer states how much of the search sits in a junk folder; before the
 * parameter existed the only number available was the junk share of the page
 * the client had loaded, which is a page length presented as a folder total
 * (#313).
 */
export const scopeToMailbox = (
	mailboxIds: Set<string>,
	mailboxId: string | undefined,
): Set<string> => {
	if (mailboxId === undefined) return mailboxIds;
	return new Set(mailboxIds.has(mailboxId) ? [mailboxId] : []);
};

/**
 * What a label covers: the mail in its folders and the mail it was applied to,
 * as one predicate, so a listing, a search and a count agree.
 */
export const labelScopeOf = async (
	client: { labelMailbox: Pick<ILabelMailboxRepository, "listByLabel"> },
	labelId: string,
): Promise<LabelScope> => ({
	labelId,
	folderMailboxIds: (await client.labelMailbox.listByLabel(labelId)).map(
		(row) => row.mailboxId,
	),
});

/** What {@link readUnifiedThreads} asks of the client. */
export interface UnifiedThreadReadClient {
	labelMailbox: Pick<ILabelMailboxRepository, "listByLabel">;
	threadMessage: {
		listByDate(
			accountConfigId: string,
			options?: ReturnType<typeof buildListAllThreadsOptions>,
		): Promise<ResultList<ThreadMessageItem>>;
		listByStarred(
			accountConfigId: string,
			options?: ReturnType<typeof buildListStarredThreadsOptions>,
		): Promise<ResultList<ThreadMessageItem>>;
		searchByDate(
			accountConfigId: string,
			search: SearchOptions,
			options?: ReturnType<typeof buildSearchAllThreadsOptions>,
		): Promise<ResultList<ThreadMessageItem>>;
		countThreadsInScope(
			accountConfigId: string,
			search: SearchOptions,
			options?: { mailboxIds?: Set<string>; excludeDeleted?: boolean },
		): Promise<number>;
	};
}

/**
 * Minimal client surface `executeUnifiedThreadListing` needs, declared
 * structurally (like `ThreadSearchClient`) so the mode selection, the row
 * filters and the count are testable with an in-memory fake.
 */
export interface UnifiedThreadClient
	extends EnrichClient,
		InboxMapClient,
		UnifiedThreadReadClient {
	account: EnrichClient["account"] & InboxMapClient["account"];
	mailbox: EnrichClient["mailbox"] & InboxMapClient["mailbox"];
}

export type UnifiedThreadParams = {
	continuationToken?: string;
	order?: "asc" | "desc";
	limit?: number;
	starredOnly: boolean;
	searchText?: string;
	from?: string;
	subject?: string;
	accountId?: string;
	mailboxId?: string;
	everywhere?: boolean;
	labelId?: string;
	category?: MessageCategory[];
	unread?: boolean;
	attachments?: boolean;
	muted?: boolean;
	sent?: SentDateRange;
	count: boolean;
	results: boolean;
};

export interface UnifiedThreadPage {
	/** Absent when the results were refused. */
	rows?: ThreadMessageItem[];
	continuationToken?: string;
	/** Absent when it was not asked for. */
	count?: number;
	mailboxIdToAccountId: Map<string, string>;
}

/**
 * Run the cross-account listing: pick the mode, apply the row criteria inside
 * the query, and optionally count the matches. The rows are as they are stored;
 * each caller gives them its own shape. The caller brings the sources too, because
 * it needs the same ones for that shape.
 *
 * `count` names the whole match, never the page: a page size bounds the rows a
 * response carries and has no bearing on how much matches, so pressing "load
 * more" cannot move it. It counts conversations, the unit the listing renders
 * once its per-mailbox rows are collapsed by `threadId`. `results: false` reads
 * the count alone, which is how a header total is fetched without also paying
 * for a page of mail.
 */
export const readUnifiedThreads = async (
	client: UnifiedThreadReadClient,
	accountConfigId: string,
	params: UnifiedThreadParams,
	sources: MailSources,
): Promise<UnifiedThreadPage> => {
	const searching =
		params.everywhere === true ||
		(params.searchText !== undefined && params.searchText.length > 0);
	const {
		mailboxIdToAccountId,
		inboxMailboxIds: everyInboxMailboxId,
		starredMailboxIds: everyStarredMailboxId,
		searchMailboxIds: everySearchMailboxId,
		virtualCopyMailboxIds,
	} = inboxMailboxMapOf(sources);

	const label =
		params.labelId === undefined
			? undefined
			: await labelScopeOf(client, params.labelId);

	// The account and folder scopes apply before the mode picks a set, so the
	// listing, the search and the count all narrow by the same rule. Account
	// first, folder second: the folder intersects what the account left, so a
	// folder of another account narrows to nothing rather than reinstating one.
	const narrow = (mailboxIds: Set<string>): Set<string> =>
		scopeToMailbox(
			scopeToAccount(mailboxIds, mailboxIdToAccountId, params.accountId),
			params.mailboxId,
		);
	// A label replaces INBOX as the listing scope: its mail sits anywhere a
	// search reaches, Junk included.
	const listingMailboxIds = narrow(
		label === undefined ? everyInboxMailboxId : everySearchMailboxId,
	);
	const starredMailboxIds = narrow(everyStarredMailboxId);
	const searchMailboxIds = narrow(everySearchMailboxId);

	// Asked for by itself, a folder is read even where no search reaches it.
	const folder = params.everywhere
		? sources.mailboxes.find(
				({ mailboxId, accountId }) =>
					mailboxId === params.mailboxId &&
					(params.accountId ?? accountId) === accountId,
			)
		: undefined;
	if (folder) mailboxIdToAccountId.set(folder.mailboxId, folder.accountId);

	// Search widens past INBOX to every folder it may reach; `starred=true`
	// still narrows it to the starred scope, so the two compose.
	const searchScope = folder
		? new Set([folder.mailboxId])
		: params.starredOnly
			? starredMailboxIds
			: searchMailboxIds;
	const scope = searching
		? searchScope
		: params.starredOnly
			? starredMailboxIds
			: listingMailboxIds;

	const search = {
		...buildUnifiedThreadSearch(params),
		...(label ? { label } : {}),
	};
	const page = {
		continuationToken: params.continuationToken,
		order: params.order,
		limit: params.limit,
	};

	const response: UnifiedThreadPage = { mailboxIdToAccountId };

	if (scope.size === 0) {
		return {
			...response,
			...(params.results ? { rows: [] } : {}),
			...(params.count ? { count: 0 } : {}),
		};
	}

	if (params.results) {
		const result = searching
			? await client.threadMessage.searchByDate(
					accountConfigId,
					search,
					buildSearchAllThreadsOptions(page, searchScope),
				)
			: params.starredOnly
				? await client.threadMessage.listByStarred(
						accountConfigId,
						buildListStarredThreadsOptions(page, starredMailboxIds, search),
					)
				: await client.threadMessage.listByDate(
						accountConfigId,
						buildListAllThreadsOptions(page, listingMailboxIds, search),
					);

		// Search spans folders, so it is the one mode that can see the same mail
		// twice — through its real folder and through a virtual copy of it. The
		// INBOX and starred listings each read a scope that already holds one row
		// per message, so they are left exactly as they were.
		response.rows = searching
			? dedupeByMessageId(result.items, (row) =>
					virtualCopyMailboxIds.has(row.mailboxId),
				)
			: result.items;
		response.continuationToken = result.continuationToken;
	}

	if (params.count) {
		response.count = await client.threadMessage.countThreadsInScope(
			accountConfigId,
			search,
			{ mailboxIds: scope, excludeDeleted: true },
		);
	}

	return response;
};

/** A count, and whether it stopped before the end, which only one with text does. */
export const countOf = (
	{
		searchText,
		from,
		subject,
	}: Pick<UnifiedThreadParams, "searchText" | "from" | "subject">,
	count: number,
): Pick<ThreadSearchResponse, "count" | "hasMoreThanCount"> => ({
	count,
	...(Boolean(searchText || from || subject) &&
		count >= TEXT_SEARCH_COUNT_CAP && { hasMoreThanCount: true }),
});

/** {@link readUnifiedThreads} in the shape the API answers with. */
export const executeUnifiedThreadListing = async (
	client: UnifiedThreadClient,
	accountConfigId: string,
	params: UnifiedThreadParams,
	publicOrigin: string,
): Promise<ThreadSearchResponse> => {
	const labels = params.results
		? startRead(client.label.listByAccountConfig(accountConfigId))
		: undefined;
	const sources = await readMailSources(
		accountConfigId,
		client,
		params.everywhere === true,
	);
	const { rows, continuationToken, count, mailboxIdToAccountId } =
		await readUnifiedThreads(client, accountConfigId, params, sources);
	return {
		...(rows
			? {
					items: await enrichThreadRows(
						rows,
						client,
						accountConfigId,
						publicOrigin,
						{
							labels,
							accountIdByMailboxId: mailboxIdToAccountId,
							settings: sources.settings,
						},
					),
					continuationToken,
				}
			: {}),
		...(count === undefined ? {} : countOf(params, count)),
	};
};

const toArray = <T>(value: T | T[] | undefined): T[] | undefined => {
	if (value === undefined) return undefined;
	return Array.isArray(value) ? value : [value];
};

/**
 * A query-string boolean, as three states.
 *
 * Query strings carry text; openapi-backend coerces where the schema says
 * boolean and leaves the raw string where it cannot, so both forms are read.
 * Anything else — absent, or a value that is neither — is `undefined`, and
 * every caller below decides what that means for its own parameter. Folding
 * "not stated" into `false` would turn an absent `unread` into "only read
 * mail": a filter nobody asked for, and the opposite of the one they might
 * have meant.
 */
const toBoolean = (
	value: boolean | string | undefined,
): boolean | undefined => {
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	return undefined;
};

export const UnifiedThreadOperations: Record<
	UnifiedThreadOperationIds,
	OperationHandler<UnifiedThreadOperationIds>
> = {
	UnifiedThreadOperations_listAllThreads: async (
		context: Context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const {
			continuationToken,
			order,
			limit,
			starred,
			query,
			from,
			subject,
			accountId,
			mailboxId,
			everywhere,
			labelId,
			category,
			unread,
			attachments,
			muted,
			before,
			after,
			count,
			results,
		} = context.request.query as {
			continuationToken?: string;
			order?: "asc" | "desc";
			limit?: number;
			starred?: boolean | string;
			query?: string;
			from?: string;
			subject?: string;
			accountId?: string;
			mailboxId?: string;
			everywhere?: boolean | string;
			labelId?: string;
			category?: MessageCategory | MessageCategory[];
			unread?: boolean | string;
			attachments?: boolean | string;
			muted?: boolean | string;
			before?: string;
			after?: string;
			count?: boolean | string;
			results?: boolean | string;
		};

		// Whitespace-only text is not a search: it would widen the scope to every
		// folder while matching nothing in particular. The two field parameters
		// are trimmed on the same rule, and neither widens the scope at all.
		const searchText = query?.trim();
		const fromText = from?.trim();
		const subjectText = subject?.trim();

		return executeUnifiedThreadListing(
			ctx.client,
			accountConfigId,
			{
				continuationToken,
				order,
				limit,
				// Absent means unstated for all of them, and each says what it does with
				// that: the row filters drop out of the predicate, the account scope
				// stays the cross-account aggregate, `count` is off unless it is asked
				// for, and `results` is on unless it is refused.
				starredOnly: toBoolean(starred) === true,
				searchText: searchText || undefined,
				from: fromText || undefined,
				subject: subjectText || undefined,
				accountId: accountId || undefined,
				mailboxId: mailboxId || undefined,
				everywhere: toBoolean(everywhere) === true,
				labelId: labelId || undefined,
				category: toArray(category),
				unread: toBoolean(unread),
				attachments: toBoolean(attachments),
				muted: toBoolean(muted),
				sent: unwrap(sentDateRange({ before, after })),
				count: toBoolean(count) === true,
				results: toBoolean(results) !== false,
			},
			ctx.config.publicOrigin,
		);
	},
};
