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
	type MessageItem,
	type OrganizeJobRequestItem,
	type SentDateRange,
} from "@remit/data-ports";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { FilterDisabledReason, FilterState } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	evaluateRule,
	type FilterMessage,
	FilterPipeline,
	moveDestination,
	outcomesOf,
	ownedAccount,
	PlacementMoveService,
	type PreparedFilters,
	type RuleNarrowing,
	ruleNarrowing,
	sentDateRange,
	settleSideBySide,
} from "@remit/mailbox-service";
import { buildFilterConfig } from "@remit/mailbox-service/filter-config";
import type { RemitClient } from "./data-client.js";
import { unwrap } from "./refusal.js";

/**
 * Hard cap on both the previewed and the applied set. A back-apply is a
 * data-heavy corpus pass (remit-data-heavy: frugal), bounded by counting
 * MATCHES as it pages a store-side narrowed listing, and the final match set
 * never exceeds this. It bounds the answer, never the corpus the question is
 * asked of (#459).
 */
export const ORGANIZE_MATCH_LIMIT = 500;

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

export const predicateFromInput = (
	input: OrganizeInput,
): OrganizePredicate => ({
	rule: filterRuleFromClauses({
		matchOperator: input.matchOperator,
		literalClauses: input.literalClauses,
	}),
	actionLabelId: input.actionLabelId,
	actionMailboxId: input.actionMailboxId,
});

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
	const result = await matchOrganize(
		buildOrganizeMatchDeps(client),
		accountConfigId,
		predicateFromInput(input),
		ORGANIZE_MATCH_LIMIT,
	);
	if (result.rejected) throw new BadRequestError(result.rejected.message);
	return {
		matchedCount: result.messageIds.length,
		messageIds: result.messageIds,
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

/** The folders a snapshot job runs over: its source folder, or every folder. */
export const scopeFromJob = (
	job: Pick<OrganizeJobRequestItem, "sourceMailboxId">,
): OrganizeMatchScope =>
	job.sourceMailboxId === FILTER_NO_ACTION
		? WHOLE_CORPUS
		: { kind: "SourceFolder", mailboxId: job.sourceMailboxId };

/**
 * One corpus message projected onto the fields a literal clause matches
 * against, paired with its id. Sourced from the core thread rows.
 */
export interface OrganizeCandidate {
	messageId: string;
	message: FilterMessage;
	/** Where the listing resumes right after this row. */
	position: string;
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
	mailboxIds?: readonly string[];
}

/** What to count, from which position on. */
export interface OrganizeCountQuery extends RuleNarrowing, SentDateRange {
	position: string;
	mailboxIds?: readonly string[];
}

/**
 * Where a pass looks and which standing filter it runs for. A filter
 * back-apply narrows the corpus to the inbox and matches a body-content clause
 * on the stored preview; an "all like these" pass reads every folder, or the
 * one source folder its job names.
 */
export type OrganizeMatchScope =
	| { kind: "Corpus" }
	| { kind: "Filter"; filterId: string; mailboxIds: readonly string[] }
	| { kind: "SourceFolder"; mailboxId: string };

export const WHOLE_CORPUS: OrganizeMatchScope = { kind: "Corpus" };

const scopeMailboxIds = (
	scope: OrganizeMatchScope,
): readonly string[] | undefined => {
	switch (scope.kind) {
		case "Filter":
			return scope.mailboxIds;
		case "SourceFolder":
			return [scope.mailboxId];
		default:
			return undefined;
	}
};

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
	/**
	 * How many rows the same listing holds after a position, counted by the
	 * store: exact for a folder sweep, an upper bound for a rule the rows are
	 * still refined by.
	 */
	countAccountFilterMessages: (
		accountConfigId: string,
		query: OrganizeCountQuery,
	) => Promise<number>;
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

/**
 * The matched ids, the store position right after the row that filled the
 * cap, and how many rows of the selection the store holds past it: exact for
 * a folder sweep, an upper bound for a rule. Both are empty when the pass
 * reached the end of the selection.
 */
export interface OrganizeMatched {
	rejected: null;
	messageIds: string[];
	nextPosition: string;
	remainingCount: number;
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
 * The store selects on the clause terms, this refines what it returned and
 * stops at `limit` MATCHES, starting at `startPosition`. Serves
 * `From`/`Subject` clauses at full fidelity from the core thread rows;
 * body-content (`HasWords`) clauses are refused before this runs (see
 * {@link bodyContentRejection}).
 *
 * The terms are a narrowing, not the verdict, so every page is still run
 * through the rule — and paging
 * continues until the cap fills or the store runs out, which is what makes the
 * bound a bound on results rather than on the newest `limit` rows (#459).
 * The row that fills the cap names where a continuing batch starts, so it
 * neither repeats a message this one returned nor skips one this one never
 * read. Deduped by message id, so a row a page repeats is one match. The same
 * mail filed in two folders is two rows, a copy row per folder past the first
 * (`deriveCopyMessageId`), except on a Gmail account, which keeps one row per
 * message; each row is its own match, because each is a placement to act on.
 */
const matchLiteral = async (
	deps: OrganizeMatchDeps,
	accountConfigId: string,
	predicate: OrganizePredicate,
	limit: number,
	scope: OrganizeMatchScope,
	startPosition: string,
): Promise<Omit<OrganizeMatched, "rejected">> => {
	const finished = { nextPosition: "", remainingCount: 0 };
	const { getDomain } = await import("tldts");
	const sweep = isFolderSweep(predicate.rule, scope);
	const narrowing = sweep
		? FOLDER_SWEEP
		: ruleNarrowing(predicate.rule, getDomain);
	if (!narrowing) return { messageIds: [], ...finished };
	const selection = {
		...narrowing,
		mailboxIds: scopeMailboxIds(scope),
		sentAfter: predicate.sentAfter,
		sentBefore: predicate.sentBefore,
	};

	const matched: string[] = [];
	const seen = new Set<string>();
	let continuationToken: string | undefined = startPosition || undefined;
	do {
		const page = await deps.listAccountFilterMessages(accountConfigId, {
			...selection,
			readsClassifierScores: filterRuleTestsClassification(predicate.rule),
			limit,
			continuationToken,
		});
		for (const { messageId, message, position } of page.items) {
			if (seen.has(messageId)) continue;
			seen.add(messageId);
			if (!sweep && !evaluateRule(predicate.rule, message, getDomain)) {
				continue;
			}
			matched.push(messageId);
			if (matched.length < limit) continue;
			const remainingCount = await deps.countAccountFilterMessages(
				accountConfigId,
				{ ...selection, position },
			);
			return {
				messageIds: matched,
				nextPosition: remainingCount > 0 ? position : "",
				remainingCount,
			};
		}
		continuationToken = page.continuationToken;
	} while (continuationToken);
	return { messageIds: matched, ...finished };
};

/**
 * The matcher shared by preview and apply — the previewed set equals the applied
 * set for the same input. Read-only. Returns the matching message ids, bounded.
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
	limit: number = ORGANIZE_MATCH_LIMIT,
	scope: OrganizeMatchScope = WHOLE_CORPUS,
	startPosition = "",
): Promise<OrganizeMatchResult> => {
	const rejection =
		scope.kind === "Filter" ? null : organizePredicateRejection(predicate);
	if (rejection) return { rejected: rejection };
	const batch = await matchLiteral(
		deps,
		accountConfigId,
		predicate,
		limit,
		scope,
		startPosition,
	);
	return { rejected: null, ...batch };
};

/**
 * The corpus read for a back-apply: one page of the account's messages,
 * newest-first across every mailbox, with the clause terms evaluated in the
 * query.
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
	countAccountFilterMessages: (accountConfigId, query) =>
		client.threadMessage.countByFieldTerms(accountConfigId, query.terms, {
			operator: query.operator,
			excludeDeleted: true,
			mailboxIds: query.mailboxIds,
			sentAfter: query.sentAfter,
			sentBefore: query.sentBefore,
			position: query.position,
		}),
});

/**
 * The exclusive-move arm of a back-apply, wired exactly like the body-sync
 * placement mover (`sync-message-body.ts`): the local-first
 * {@link PlacementMoveService} over the shared message-management queue. A move
 * commits locally (marker + ThreadMessage + Message row) and enqueues a
 * `PLACEMENT_MOVE_PUSH` for the reconciler; its marker state engine makes a
 * redelivered job idempotent (mirrors #1297).
 */
export const buildOrganizeMoveService = (
	client: RemitClient<"messageManagement">,
): PlacementMoveService =>
	new PlacementMoveService({
		messageService: client.message,
		markerService: client.placementMove,
		addressService: client.address,
		mailboxSpecialUseService: client.mailboxSpecialUse,
		mailboxService: client.mailbox,
		queue: client.queues.messageManagement,
	});

export interface ApplyOrganizeDeps {
	client: RemitClient<never>;
	moveService: PlacementMoveService;
}

export interface ApplyOrganizeResult {
	applied: number;
	failed: number;
	/** Why each failed message failed, as the job reports it. */
	failures: string[];
}

/**
 * Apply the back-apply action to every matched message, reusing the index-time
 * apply plumbing: an idempotent MessageLabel upsert (additive) with
 * `appliedByFilterId` deliberately ABSENT — this path attributes to no filter,
 * exactly like a hand-applied label (RFC 034 Decision 3.3) — and an idempotent
 * folder move (exclusive). One poisoned message never fails the batch; it is
 * counted as failed and the pass continues.
 *
 * Every requested move happens. A standing filter acts at exactly two moments —
 * when a message is first seen, and when the user presses "run rules now" — and
 * holds no claim on that message afterwards, so it never arbitrates against a
 * later user-initiated apply (reader #497). Cross-filter precedence stays where
 * two filters collide over the same message at the same trigger
 * (`FilterPipeline`), and `applied` therefore counts moves
 * that actually happened.
 */
export const applyOrganize = async (
	deps: ApplyOrganizeDeps,
	accountConfigId: string,
	messageIds: readonly string[],
	predicate: OrganizePredicate,
): Promise<ApplyOrganizeResult> => {
	const { client, moveService } = deps;
	const applyLabel =
		predicate.actionLabelId !== FILTER_NO_ACTION &&
		predicate.actionLabelId !== "";
	const applyMove =
		predicate.actionMailboxId !== FILTER_NO_ACTION &&
		predicate.actionMailboxId !== "";

	// A folder of another account is not this action's to fill: that mail is
	// skipped, label and all, as if it had not matched.
	type MessageOutcome = { kind: "applied" } | { kind: "skipped" };

	const folderAccountId =
		applyLabel && applyMove
			? await client.mailbox.resolveAccountId(predicate.actionMailboxId)
			: undefined;

	const sourceOf = async (messageId: string) => {
		const { mailboxId } = await client.message.get(messageId);
		const accountId = await client.mailbox.resolveAccountId(mailboxId);
		if (!accountId) {
			throw new Error(`Cannot resolve owning account for mailbox ${mailboxId}`);
		}
		return { mailboxId, accountId };
	};

	const applyLabelTo = async (messageId: string): Promise<MessageOutcome> => {
		if (applyLabel) {
			await client.messageLabel.apply({
				messageId,
				labelId: predicate.actionLabelId,
				accountConfigId,
			});
		}
		return { kind: "applied" };
	};

	const applyWithMoves = () =>
		moveService.moveSideBySide(
			accountConfigId,
			messageIds,
			async (messageId, move): Promise<MessageOutcome> => {
				const source = await sourceOf(messageId);
				if (applyLabel && source.accountId !== folderAccountId) {
					return { kind: "skipped" };
				}
				// The label goes first. A job that is cut off runs again, and by then it
				// no longer finds a mail that has left the folder it looks in.
				await applyLabelTo(messageId);
				const outcome = await move(
					messageId,
					predicate.actionMailboxId,
					source.accountId,
					source.mailboxId,
				);
				return outcome === "refused"
					? { kind: "skipped" }
					: { kind: "applied" };
			},
		);

	const result: ApplyOrganizeResult = {
		applied: 0,
		failed: 0,
		failures: [],
	};
	// Per-message isolation: one poisoned message is counted, its reason kept
	// for the job, and the pass continues.
	const ended = applyMove
		? await applyWithMoves()
		: await settleSideBySide(messageIds, applyLabelTo);
	for (const [index, end] of ended.entries()) {
		if (end.status === "fulfilled") {
			if (end.value.kind === "applied") result.applied += 1;
			continue;
		}
		const reason =
			end.reason instanceof Error ? end.reason.message : String(end.reason);
		logger.warn(
			{ accountConfigId, messageId: messageIds[index], reason },
			"Organize could not apply its action to a message",
		);
		result.failed += 1;
		result.failures.push(reason);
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

export interface FilterBackApplyResult {
	rejected: null;
	matched: number;
	applied: number;
	failed: number;
	failures: string[];
	nextPosition: string;
	remainingCount: number;
}

export interface FilterBackApplyDeps {
	client: RemitClient<never>;
	matchDeps: OrganizeMatchDeps;
	moveService: PlacementMoveService;
}

/**
 * Run one standing filter over the inbox as if each matching message had just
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
	accountConfigId: string,
	filterId: string,
	startPosition = "",
): Promise<FilterBackApplyResult | OrganizeMatchRejected> => {
	const { client, matchDeps, moveService } = deps;
	const loaded = await loadFilter(client, accountConfigId, filterId);
	if (loaded.rejected) return loaded;
	const config = buildFilterConfig({
		filterService: client.filter,
		messageLabelService: client.messageLabel,
		mailboxService: client.mailbox,
		labelMailboxService: client.labelMailbox,
		placementMoveService: moveService,
	});
	const pipeline = new FilterPipeline(config, logger);

	const mailboxIds = await inboxMailboxIds(client, accountConfigId);
	const nothing: FilterBackApplyResult = {
		rejected: null,
		matched: 0,
		applied: 0,
		failed: 0,
		failures: [],
		nextPosition: "",
		remainingCount: 0,
	};
	if (mailboxIds.length === 0) return nothing;

	const scope: OrganizeMatchScope = { kind: "Filter", filterId, mailboxIds };
	const match = await matchOrganize(
		matchDeps,
		accountConfigId,
		loaded.predicate,
		ORGANIZE_MATCH_LIMIT,
		scope,
		startPosition,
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
	const result: FilterBackApplyResult = {
		...nothing,
		matched: match.messageIds.length,
		nextPosition: match.nextPosition,
		remainingCount: match.remainingCount,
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
	const folderFor = async (messageId: string): Promise<string | undefined> => {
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
		return move ? destination : FILTER_NO_ACTION;
	};
	const folders = await settleSideBySide(match.messageIds, folderFor);
	const mailsByFolder = new Map<string, string[]>();
	for (const [index, messageId] of match.messageIds.entries()) {
		const folder = folders[index];
		if (folder?.status !== "fulfilled" || folder.value === undefined) continue;
		const mails = mailsByFolder.get(folder.value) ?? [];
		mailsByFolder.set(folder.value, [...mails, messageId]);
	}
	for (const [actionMailboxId, messageIds] of mailsByFolder) {
		const outcome = await applyOrganize(
			{ client, moveService },
			accountConfigId,
			messageIds,
			{ ...predicate, actionMailboxId },
		);
		result.applied += outcome.applied;
		result.failed += outcome.failed;
		result.failures.push(...outcome.failures);
	}
	// A mail that could not be looked at fails the job once the others are done.
	outcomesOf(folders);
	return result;
};

/** Whether a job row runs a standing filter rather than its own snapshot. */
export const isFilterJob = (
	job: Pick<OrganizeJobRequestItem, "filterId">,
): boolean => job.filterId !== FILTER_NO_ACTION;
