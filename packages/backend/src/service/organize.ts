import type {
	OrganizeInput,
	OrganizePreviewResponse,
} from "@remit/api-openapi-types";
import {
	FILTER_NO_ACTION,
	type FilterItem,
	type FilterRuleV1Item,
	filterRuleFromClauses,
	filterRuleLeaves,
	filterRuleTestsClassification,
	isListPosition,
	type MessageItem,
	type OrganizeJobRequestItem,
	type SentDateRange,
} from "@remit/data-ports";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import {
	FilterDisabledReason,
	FilterState,
	MessageSystemFlag,
} from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	evaluateRule,
	type FilterMessage,
	FilterPipeline,
	moveDestination,
	outcomesOf,
	ownedAccount,
	type PreparedFilters,
	type RuleNarrowing,
	requireTrashMailbox,
	ruleNarrowing,
	sentDateRange,
	settleSideBySide,
} from "@remit/mailbox-service";
import { buildFilterConfig } from "@remit/mailbox-service/filter-config";
import type { RemitClient } from "./data-client.js";
import { unwrap } from "./refusal.js";

/**
 * How many matches one page holds. A selection has no largest size: a preview and a
 * job both read it page by page, to its end.
 */
export const ORGANIZE_PAGE_SIZE = 500;

/** As `actionLabelId`: marks as read instead of putting a label on. */
const MARK_AS_READ = MessageSystemFlag.Seen;

/** As `actionMailboxId` of a request: the Trash folder of its account. */
const TRASH = "\\Trash";

/**
 * The predicate + action for one back-apply pass — the OrganizeInput fields,
 * flattened. The action fields carry absence as the `"None"` sentinel (RFC 034
 * Decision 3.1).
 */
export interface OrganizePredicate extends SentDateRange {
	rule: FilterRuleV1Item;
	actionLabelId: string;
	actionMailboxId: string;
}

/**
 * What a request asks for. `\\Trash` becomes the folder itself: a preview counts without
 * one, and a job is refused, so that the person can appoint it.
 */
export const predicateFromInput = async (
	client: Pick<RemitClient, "mailboxSpecialUse">,
	accountId: string,
	input: OrganizeInput,
	mode: "preview" | "job",
): Promise<OrganizePredicate> => {
	const trashFolder = async (): Promise<string> => {
		const role = await client.mailboxSpecialUse.resolveTrashRole(accountId);
		if (mode === "job") {
			return requireTrashMailbox(role, "resolved", accountId).mailboxId;
		}
		const trash = trashMailboxAt(role, "resolved");
		return trash.allowed ? trash.mailbox.mailboxId : FILTER_NO_ACTION;
	};
	return {
		rule: filterRuleFromClauses({
			matchOperator: input.matchOperator,
			literalClauses: input.literalClauses,
		}),
		actionLabelId: input.actionLabelId,
		actionMailboxId:
			input.actionMailboxId === TRASH
				? await trashFolder()
				: input.actionMailboxId,
	};
};

/**
 * Which mail a person counted, as the preview hands it out in `startPosition`: the mail
 * of one account that Remit had at `until`, from the list position `after` on.
 */
export interface OrganizeSelection {
	accountId: string;
	until: number;
	after: string;
}

export const START_POSITION_MALFORMED =
	"startPosition is not one that a preview of this account returned.";

export const writeSelection = (selection: OrganizeSelection): string =>
	btoa(JSON.stringify(selection));

const parsedSelection = (token: string): Partial<OrganizeSelection> => {
	try {
		return Object(JSON.parse(atob(token)));
	} catch {
		return {};
	}
};

const readSelection = (token: string): OrganizeSelection | null => {
	const { accountId, until, after } = parsedSelection(token);
	return typeof accountId === "string" &&
		typeof until === "number" &&
		(after === "" || (typeof after === "string" && isListPosition(after)))
		? { accountId, until, after }
		: null;
};

/** The selection a request is about, or without one the mail that is there now. */
export const selectionFor = (
	accountId: string,
	{ startPosition }: OrganizeInput,
): OrganizeSelection => {
	if (!startPosition) return { accountId, until: Date.now(), after: "" };
	const selection = readSelection(startPosition);
	if (selection?.accountId !== accountId) {
		throw new BadRequestError(START_POSITION_MALFORMED);
	}
	return selection;
};

/**
 * The folders whose mail a rule looks at: those of the account, and not the one the mail
 * goes to. A label still has to reach the mail that is there already.
 */
const accountScope = async (
	client: Pick<RemitClient, "mailbox">,
	accountId: string,
	{ actionLabelId, actionMailboxId }: OrganizePredicate,
): Promise<OrganizeMatchScope> => {
	const mailboxes = await client.mailbox.listAllByAccount(accountId);
	const skipped =
		actionLabelId === FILTER_NO_ACTION ? actionMailboxId : undefined;
	return {
		kind: "Account",
		mailboxIds: mailboxes
			.map(({ mailboxId }) => mailboxId)
			.filter((mailboxId) => mailboxId !== skipped),
	};
};

export const previewOrganizeFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
	input: OrganizeInput,
): Promise<OrganizePreviewResponse> => {
	unwrap(
		ownedAccount(await client.account.get(accountId), accountConfigId, "read"),
	);
	if (input.filterId) {
		throw new BadRequestError(
			"Preview takes a rule, not a saved filter. Run the filter to apply it.",
		);
	}
	const selection = selectionFor(accountId, input);
	const predicate = await predicateFromInput(
		client,
		accountId,
		input,
		"preview",
	);
	const page = await matchOrganize(
		buildOrganizeMatchDeps(client),
		accountConfigId,
		predicate,
		{
			scope: await accountScope(client, accountId, predicate),
			until: selection.until,
			startPosition: selection.after,
		},
	);
	if (page.rejected) throw new BadRequestError(page.rejected.message);
	return {
		matchedCount: page.messageIds.length,
		messageIds: page.messageIds,
		startPosition: writeSelection(selection),
		nextPosition:
			page.nextPosition &&
			writeSelection({ ...selection, after: page.nextPosition }),
	};
};

const boundOf = (bound: string): string | undefined =>
	bound === FILTER_NO_ACTION ? undefined : bound;

/**
 * The predicate a back-apply job snapshotted onto its row, read back verbatim so
 * the worker runs exactly what the request asked for, date facet included.
 */
export const predicateFromJob = (
	job: OrganizeJobRequestItem,
): OrganizePredicate => {
	const sent = sentDateRange({
		before: boundOf(job.sentBefore),
		after: boundOf(job.sentAfter),
	});
	if (!sent.ok) {
		throw new Error(
			`Organize job ${job.organizeJobId} carries an unreadable date facet: ${sent.refusal.message}`,
		);
	}
	return {
		rule: job.rule,
		actionLabelId: job.actionLabelId,
		actionMailboxId: job.actionMailboxId,
		...sent.value,
	};
};

export interface OrganizePass {
	scope: OrganizeMatchScope;
	/** Epoch milliseconds. Mail that Remit got later is left alone. */
	until: number;
	/** Where a page starts, or empty for the newest message. */
	startPosition: string;
	limit?: number | undefined;
}

/** What a snapshot job goes over: its source folder, or what the person counted. */
export const passOfJob = async (
	client: Pick<RemitClient, "mailbox">,
	job: OrganizeJobRequestItem,
	predicate: OrganizePredicate,
): Promise<OrganizePass> => {
	if (job.sourceMailboxId !== FILTER_NO_ACTION) {
		return {
			scope: { kind: "SourceFolder", mailboxIds: [job.sourceMailboxId] },
			until: job.createdAt,
			startPosition: job.nextPosition,
		};
	}
	const selection = readSelection(job.startPosition);
	if (!selection) throw new Error(START_POSITION_MALFORMED);
	return {
		scope: await accountScope(client, selection.accountId, predicate),
		until: selection.until,
		startPosition: job.nextPosition || selection.after,
	};
};

/**
 * One corpus message projected onto the fields a literal clause matches
 * against, paired with its id. Sourced from the core thread rows.
 */
export interface OrganizeCandidate {
	messageId: string;
	message: FilterMessage;
	/** Where the listing resumes right after this row. */
	position: string;
	/** When Remit got it, in epoch milliseconds. */
	createdAt: number;
}

/**
 * One page of the narrowed corpus, cursored exactly as the underlying listing
 * is: an absent `continuationToken` means the store has no more rows matching
 * the terms, never that a read window ran out.
 */
export interface OrganizeCandidatePage {
	items: OrganizeCandidate[];
	continuationToken?: string;
}

/** What to ask the store for, and where to resume. */
export interface OrganizeCandidateQuery extends RuleNarrowing, SentDateRange {
	readsClassifierScores: boolean;
	limit: number;
	continuationToken?: string;
	mailboxIds: readonly string[];
}

/**
 * Where a pass looks. A filter runs over the inboxes and matches a body-content clause
 * on the stored preview, and a folder is swept whole by a rule with no tests.
 */
export interface OrganizeMatchScope {
	kind: "Account" | "Filter" | "SourceFolder";
	mailboxIds: readonly string[];
}

export interface OrganizeMatchDeps {
	/**
	 * One page of the account's messages as literal-match candidates, with the
	 * clause terms evaluated by the store. Paged rather than capped, so the
	 * caller's bound falls on matches instead of on how far back the read
	 * reached (#459).
	 */
	listAccountFilterMessages: (
		accountConfigId: string,
		query: OrganizeCandidateQuery,
	) => Promise<OrganizeCandidatePage>;
}

/**
 * Why the matcher refused a predicate. A refusal is an expected outcome of
 * asking for a rule this deployment cannot evaluate, not a fault: the HTTP
 * boundary words it as a 400 and the back-apply worker fails the job row on it,
 * neither of which may treat it as the infrastructure failure a throw would
 * make it (reader #463).
 */
export interface OrganizeRejection {
	reason:
		| "BodyContentUnsupported"
		| "FilterNotActive"
		| "FilterMissing"
		| "FolderMissing";
	message: string;
}

/** One page of matches, and where the next one starts: empty on the last page. */
export interface OrganizeMatched {
	rejected: null;
	messageIds: string[];
	nextPosition: string;
}

/** The predicate was refused: nothing matched, and nothing may be applied. */
export interface OrganizeMatchRejected {
	rejected: OrganizeRejection;
}

export type OrganizeMatchResult = OrganizeMatched | OrganizeMatchRejected;

/**
 * A `HasWords` clause matches the message body (RFC 031). The
 * live index-time filter evaluates it against the full parsed body
 * (`body-sync.ts` `toFilterMessage`); the corpus slice carries only
 * `From`/`Subject` at full fidelity and no faithful body, so it cannot serve a
 * body-content clause without silently narrowing the match to whatever preview
 * happened to be stored. A body-content clause on an "all like these" pass is
 * refused instead of returning a wrong set.
 */
export const BODY_CONTENT_REJECTION_MESSAGE =
	"Organize cannot match a body-content (HasWords) clause over the mailbox: it reads only each message's preview, not its body";

const readsBody = (rule: FilterRuleV1Item): boolean =>
	filterRuleLeaves(rule).some((leaf) => leaf.test === "hasWords");

const bodyContentRejection = (
	rule: FilterRuleV1Item,
): OrganizeRejection | null =>
	readsBody(rule)
		? {
				reason: "BodyContentUnsupported",
				message: BODY_CONTENT_REJECTION_MESSAGE,
			}
		: null;

/**
 * The refusal a predicate carries on its own, decidable without reading the
 * corpus: a body-content clause is refused up front. `createOrganizeJob` runs
 * this before enqueueing and {@link matchOrganize} runs it too, so preview, the
 * worker and the request boundary all refuse the same rule (reader #463).
 */
export const organizePredicateRejection = (
	predicate: OrganizePredicate,
): OrganizeRejection | null => bodyContentRejection(predicate.rule);

// A rule with no tests sweeps the source folder a snapshot job names. Over the
// whole corpus, for a standing filter, and at index time it matches nothing.
const isFolderSweep = (
	rule: FilterRuleV1Item,
	scope: OrganizeMatchScope,
): boolean =>
	scope.kind === "SourceFolder" &&
	rule.test.test === "allof" &&
	filterRuleLeaves(rule).length === 0;

const FOLDER_SWEEP: RuleNarrowing = { terms: [], operator: "and" };

/**
 * One page of matches. The store selects on the clause terms and this refines what it
 * returned, so it reads on until the page is full or the store runs out, and a rule
 * reaches old mail too (#459). After a full page the next one starts, and that one can
 * turn out empty.
 */
const matchLiteral = async (
	deps: OrganizeMatchDeps,
	accountConfigId: string,
	predicate: OrganizePredicate,
	{ scope, until, startPosition, limit = ORGANIZE_PAGE_SIZE }: OrganizePass,
): Promise<Omit<OrganizeMatched, "rejected">> => {
	const { getDomain } = await import("tldts");
	const sweep = isFolderSweep(predicate.rule, scope);
	const narrowing = sweep
		? FOLDER_SWEEP
		: ruleNarrowing(predicate.rule, getDomain);
	if (!narrowing) return { messageIds: [], nextPosition: "" };

	const matched = new Set<string>();
	let continuationToken: string | undefined = startPosition || undefined;
	do {
		const page = await deps.listAccountFilterMessages(accountConfigId, {
			...narrowing,
			mailboxIds: scope.mailboxIds,
			sentAfter: predicate.sentAfter,
			sentBefore: predicate.sentBefore,
			readsClassifierScores: filterRuleTestsClassification(predicate.rule),
			limit,
			continuationToken,
		});
		for (const { messageId, message, position, createdAt } of page.items) {
			if (createdAt > until) continue;
			if (!sweep && !evaluateRule(predicate.rule, message, getDomain)) {
				continue;
			}
			matched.add(messageId);
			if (matched.size === limit) {
				return { messageIds: [...matched], nextPosition: position };
			}
		}
		continuationToken = page.continuationToken;
	} while (continuationToken);
	return { messageIds: [...matched], nextPosition: "" };
};

/**
 * The matcher shared by preview and apply, so a job changes what the preview counted.
 * Read-only.
 *
 * - An ad-hoc predicate with no clause matches nothing: a run-now request
 *   carries none, and an empty predicate must never sweep the whole mailbox.
 * - A predicate the corpus read cannot evaluate (a body-content clause on an
 *   "all like these" pass, see {@link bodyContentRejection}) comes back as a
 *   rejection, so a caller can tell a refused rule from a broken deployment
 *   (reader #463).
 */
export const matchOrganize = async (
	deps: OrganizeMatchDeps,
	accountConfigId: string,
	predicate: OrganizePredicate,
	pass: OrganizePass,
): Promise<OrganizeMatchResult> => {
	const rejection =
		pass.scope.kind === "Filter" ? null : organizePredicateRejection(predicate);
	if (rejection) return { rejected: rejection };
	return {
		rejected: null,
		...(await matchLiteral(deps, accountConfigId, predicate, pass)),
	};
};

/**
 * The corpus read for a back-apply: one page of the messages in these folders,
 * newest first, with the clause terms evaluated in the query.
 *
 * `From`/`Subject`/`listId` come from the row verbatim (full fidelity), so a
 * `From`, `Subject`, `FromDomain` or `ListId` clause matches here exactly as it
 * does at index time. `text` is the row's stored body preview (`snippet`),
 * the same text search matches free words against. An "all like these" pass
 * refuses a body-content (`HasWords`) clause before reading it (see
 * {@link bodyContentRejection}); a filter back-apply matches it on the
 * preview, the mail search showed the user when the rule was made (#1354).
 */
const listAccountFilterMessagesFromClient =
	(
		client: RemitClient<never>,
	): OrganizeMatchDeps["listAccountFilterMessages"] =>
	async (accountConfigId, query) => {
		const page = await client.threadMessage.listByFieldTerms(
			accountConfigId,
			query.terms,
			{
				operator: query.operator,
				limit: query.limit,
				continuationToken: query.continuationToken,
				excludeDeleted: true,
				mailboxIds: query.mailboxIds,
				sentAfter: query.sentAfter,
				sentBefore: query.sentBefore,
			},
		);
		const scoresById = new Map(
			query.readsClassifierScores && page.items.length > 0
				? (
						await client.message.get(page.items.map((row) => row.messageId))
					).map((message) => [message.messageId, message.classifierScores])
				: [],
		);
		return {
			items: page.items.map((row) => ({
				messageId: row.messageId,
				position: row.position,
				createdAt: row.createdAt,
				message: {
					from: row.fromEmail ?? "",
					fromName: row.fromName ?? "",
					subject: row.subject ?? "",
					text: row.snippet ?? "",
					listId: row.listId ?? "",
					classifierScores: scoresById.get(row.messageId) ?? [],
				},
			})),
			continuationToken: page.continuationToken,
		};
	};

/** The matcher deps for the running backend/worker. */
export const buildOrganizeMatchDeps = (
	client: RemitClient<never>,
): OrganizeMatchDeps => ({
	listAccountFilterMessages: listAccountFilterMessagesFromClient(client),
});

export interface ApplyOrganizeResult {
	applied: number;
	failed: number;
	/** Why each failed message failed, as the job reports it. */
	failures: string[];
	/** The account whose mail server has to follow, when there is one. */
	queuedFor?: string;
}

/**
 * Applies the action to every matched mail: the label or the read mark, and then the
 * move. The label has no `appliedByFilterId`, as if a person had put it there (RFC 034
 * Decision 3.3). A mail that can't have its label is counted as failed and stays where
 * it is, and the pass goes on. A folder of another account is not this action's to fill:
 * that mail is skipped, label and all, as if it had not matched.
 *
 * Every requested move happens. A standing filter acts when a mail is first seen and
 * when the person presses "run rules now", and holds no claim on it afterwards
 * (reader #497).
 */
export const applyOrganize = async (
	client: RemitClient<"sync">,
	accountConfigId: string,
	messageIds: readonly string[],
	{ actionLabelId, actionMailboxId }: OrganizePredicate,
): Promise<ApplyOrganizeResult> => {
	const result: ApplyOrganizeResult = { applied: 0, failed: 0, failures: [] };
	const moves = actionMailboxId !== FILTER_NO_ACTION && actionMailboxId !== "";
	const marksRead = actionLabelId === MARK_AS_READ;

	/** Resolves with the mails that have the label, or the read mark. */
	const label = async (
		accountId: string,
		mails: readonly string[],
	): Promise<string[]> => {
		if (actionLabelId === FILTER_NO_ACTION || actionLabelId === "") {
			return [...mails];
		}
		const ended = await settleSideBySide<string, unknown>(mails, (messageId) =>
			marksRead
				? client.flagQueue.markAsRead(accountConfigId, messageId, accountId)
				: client.messageLabel.apply({
						messageId,
						labelId: actionLabelId,
						accountConfigId,
					}),
		);
		return ended.flatMap((end, index) => {
			const messageId = mails[index];
			if (end.status === "fulfilled") return [messageId];
			const reason =
				end.reason instanceof Error ? end.reason.message : String(end.reason);
			logger.warn(
				{ accountConfigId, messageId, reason },
				"Organize could not apply its label to a message",
			);
			result.failed += 1;
			result.failures.push(reason);
			return [];
		});
	};

	const folderAccountId = moves
		? await client.mailbox.resolveAccountId(actionMailboxId)
		: undefined;
	if (folderAccountId === null) {
		throw new Error(`The folder ${actionMailboxId} no longer exists`);
	}
	const places = await client.message.placesOf(messageIds);
	for (const [from, mails] of Map.groupBy(places, (mail) => mail.listedIn)) {
		const accountId = await client.mailbox.resolveAccountId(from);
		if (!accountId || accountId !== (folderAccountId ?? accountId)) continue;
		if (moves || marksRead) result.queuedFor = accountId;
		const labelled = await label(
			accountId,
			mails.map(({ messageId }) => messageId),
		);
		const done = moves
			? await client.moveMails(accountId, labelled, {
					to: actionMailboxId,
					from,
				})
			: labelled;
		result.applied += done.length;
	}
	return result;
};

const FILTER_NOT_ACTIVE_MESSAGE =
	"This filter is turned off or has expired. Turn it on to run it over the inbox.";

const FOLDER_MISSING_MESSAGE =
	"The folder this filter moves mail into no longer exists, so the filter was turned off. Pick another folder in the rule, then turn it on.";

const FILTER_MISSING_MESSAGE =
	"This filter was deleted before it could run over the inbox.";

const rejectFilter = (
	reason: OrganizeRejection["reason"],
	message: string,
): OrganizeMatchRejected => ({ rejected: { reason, message } });

/** A standing filter's predicate and action, read the way index time reads them. */
const predicateFromFilter = (filter: FilterItem): OrganizePredicate => ({
	rule: filter.rule,
	actionLabelId: filter.actionLabelId,
	actionMailboxId: filter.actionMailboxId,
});

interface LoadedFilter {
	rejected: null;
	filter: FilterItem;
	predicate: OrganizePredicate;
}

/**
 * Read the filter a job names: refused when it was deleted or is not Active,
 * since index time evaluates neither.
 */
const loadFilter = async (
	client: Pick<RemitClient, "filter">,
	accountConfigId: string,
	filterId: string,
): Promise<LoadedFilter | OrganizeMatchRejected> => {
	const stored = await client.filter
		.get(accountConfigId, filterId)
		.catch((error: unknown) => {
			if (error instanceof NotFoundError) return null;
			throw error;
		});
	if (!stored) return rejectFilter("FilterMissing", FILTER_MISSING_MESSAGE);
	const filter = await client.filter.refreshExpiry(stored);
	if (filter.state !== FilterState.Active) {
		return rejectFilter("FilterNotActive", FILTER_NOT_ACTIVE_MESSAGE);
	}
	return { rejected: null, filter, predicate: predicateFromFilter(filter) };
};

/** Every inbox under the config — the folders a filter back-apply runs over. */
const inboxMailboxIds = async (
	client: Pick<RemitClient, "account" | "mailboxSpecialUse">,
	accountConfigId: string,
): Promise<string[]> => {
	const accounts =
		await client.account.listMailSourcesByAccountConfig(accountConfigId);
	const inboxes = await Promise.all(
		accounts.map((account) =>
			client.mailboxSpecialUse.findInboxMailbox(account.accountId),
		),
	);
	return inboxes.flatMap((inbox) => (inbox ? [inbox.mailboxId] : []));
};

/**
 * The message as the index-time pipeline reads it, from its thread row. The
 * body is the stored preview, so a `HasWords` clause matches what search
 * matched. A message deleted since the match has no row.
 */
const filterMessageOf = async (
	client: Pick<RemitClient, "threadMessage">,
	accountConfigId: string,
	stored: Pick<MessageItem, "messageId" | "classifierScores">,
): Promise<FilterMessage | null> => {
	const row = await client.threadMessage
		.getByMessageId(accountConfigId, stored.messageId)
		.catch((error: unknown) => {
			if (error instanceof NotFoundError) return null;
			throw error;
		});
	if (!row) return null;
	return {
		from: row.fromEmail ?? "",
		fromName: row.fromName ?? "",
		subject: row.subject ?? "",
		text: row.snippet ?? "",
		listId: row.listId ?? "",
		classifierScores: stored.classifierScores,
	};
};

/** What one page of a job did. */
export interface OrganizedPage extends ApplyOrganizeResult {
	rejected: null;
	matched: number;
	nextPosition: string;
}

export interface FilterBackApplyDeps {
	client: RemitClient<"sync">;
	matchDeps: OrganizeMatchDeps;
}

/**
 * Run one page of a standing filter over the inbox as if each matching message had just
 * arrived. Every message the matcher returns is a match: its label always
 * applies, being additive. The index-time {@link FilterPipeline} only orders
 * the exclusive move, so the move is skipped where it names another active
 * filter. The pipeline sees the stored preview rather than the full body, so
 * its verdict on whether this filter matches is not asked; and an evaluate it
 * could not finish names no other filter, so the move goes ahead rather than
 * silently dropping out.
 */
export const backApplyFilter = async (
	deps: FilterBackApplyDeps,
	{
		accountConfigId,
		filterId,
		createdAt,
		nextPosition,
	}: Pick<
		OrganizeJobRequestItem,
		"accountConfigId" | "filterId" | "createdAt" | "nextPosition"
	>,
): Promise<OrganizedPage | OrganizeMatchRejected> => {
	const { client, matchDeps } = deps;
	const loaded = await loadFilter(client, accountConfigId, filterId);
	if (loaded.rejected) return loaded;
	const config = buildFilterConfig({
		filterService: client.filter,
		messageLabelService: client.messageLabel,
		mailboxService: client.mailbox,
		labelMailboxService: client.labelMailbox,
		moveMails: client.moveMails,
	});
	const pipeline = new FilterPipeline(config, logger);

	const mailboxIds = await inboxMailboxIds(client, accountConfigId);
	const match = await matchOrganize(
		matchDeps,
		accountConfigId,
		loaded.predicate,
		{
			scope: { kind: "Filter", mailboxIds },
			until: createdAt,
			startPosition: nextPosition,
		},
	);
	if (match.rejected) return match;

	const { filter, predicate } = loaded;
	const folderAccountId =
		filter.actionMailboxId === FILTER_NO_ACTION
			? undefined
			: await client.mailbox.resolveAccountId(filter.actionMailboxId);
	if (folderAccountId === null) {
		await client.filter.update(accountConfigId, filterId, {
			state: FilterState.Disabled,
			disabledReason: FilterDisabledReason.FolderMissing,
		});
		return rejectFilter("FolderMissing", FOLDER_MISSING_MESSAGE);
	}
	const result: OrganizedPage = {
		rejected: null,
		matched: match.messageIds.length,
		applied: 0,
		failed: 0,
		failures: [],
		nextPosition: match.nextPosition,
	};
	const active = await client.filter.listByAccountAndState(
		accountConfigId,
		FilterState.Active,
	);
	const preparedByAccount = new Map<string, Promise<PreparedFilters>>();
	const preparedFor = (accountId: string): Promise<PreparedFilters> => {
		const known = preparedByAccount.get(accountId);
		if (known) return known;
		const prepared = pipeline.prepare(accountConfigId, accountId, active);
		preparedByAccount.set(accountId, prepared);
		return prepared;
	};
	/** The folder the filter moves this mail to, or undefined when it does nothing. */
	const folderFor = async (messageId: string) => {
		const stored = await client.message
			.get(messageId)
			.catch((error: unknown) => {
				if (error instanceof NotFoundError) return null;
				throw error;
			});
		if (!stored) return;
		const message = await filterMessageOf(client, accountConfigId, stored);
		if (!message) return;
		const accountId = await client.mailbox.resolveAccountId(stored.mailboxId);
		if (!accountId) return;
		if (folderAccountId !== undefined && folderAccountId !== accountId) return;
		const prepared = await preparedFor(accountId);
		if (!prepared.filters.some((usable) => usable.filterId === filterId)) {
			return;
		}
		const destination = moveDestination(prepared, filter) ?? FILTER_NO_ACTION;
		const decision = pipeline.decide(prepared, message);
		const move = (decision.move?.filterId ?? filterId) === filterId;
		if (!move && filter.actionLabelId === FILTER_NO_ACTION) return;
		return { messageId, folder: move ? destination : FILTER_NO_ACTION };
	};
	const folders = await settleSideBySide(match.messageIds, folderFor);
	const mailsByFolder = new Map<string, string[]>();
	for (const end of folders) {
		if (end.status === "rejected" || !end.value) continue;
		const { folder, messageId } = end.value;
		const mails = mailsByFolder.get(folder);
		if (mails) mails.push(messageId);
		else mailsByFolder.set(folder, [messageId]);
	}
	for (const [actionMailboxId, mails] of mailsByFolder) {
		const outcome = await applyOrganize(client, accountConfigId, mails, {
			...predicate,
			actionMailboxId,
		});
		result.applied += outcome.applied;
		result.failed += outcome.failed;
		result.failures.push(...outcome.failures);
		result.queuedFor ??= outcome.queuedFor;
	}
	// A mail that could not be looked at fails the job once the others are done.
	outcomesOf(folders);
	return result;
};

/** Whether a job row runs a standing filter rather than its own snapshot. */
export const isFilterJob = (
	job: Pick<OrganizeJobRequestItem, "filterId">,
): boolean => job.filterId !== FILTER_NO_ACTION;
