import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	FILTER_NO_ACTION,
	type FilterItem,
	FilterRuleV1Schema,
	filterClausesFromRule,
	MAX_FILTER_RULE_DEPTH,
	MAX_FILTER_RULE_LEAVES,
	type OrganizeJobRequestItem,
} from "@remit/data-ports";
import { isNotFoundError } from "@remit/data-ports/errors";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import {
	accept,
	createFilter,
	listAccountFilters,
	ownedAccount,
	queueOrganizeJob,
	readOrganizeJob,
	updateFilter,
} from "@remit/mailbox-service";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { asJson, notFoundRefusal, refused, toolError } from "./tool-result.js";

const FILTER_WRITE = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
} as const;

const toFilter = (item: FilterItem) => ({
	filterId: item.filterId,
	name: item.name,
	scope: item.scope,
	expiresAt: item.expiresAt,
	state: item.state,
	disabledReason: item.disabledReason,
	...filterClausesFromRule(item.rule),
	rule: item.rule,
	priority: item.priority,
	stop: item.stop,
	actionLabelId: item.actionLabelId,
	actionMailboxId: item.actionMailboxId,
	ruleChangedAt: item.ruleChangedAt,
	createdAt: item.createdAt,
	updatedAt: item.updatedAt,
});

const toOrganizeJob = (job: OrganizeJobRequestItem) => ({
	organizeJobId: job.organizeJobId,
	state: job.state,
	filterId: job.filterId,
	matchedCount: job.matchedCount,
	appliedCount: job.appliedCount,
	failedCount: job.failedCount,
	errorMessage: job.errorMessage,
	createdAt: job.createdAt,
	updatedAt: job.updatedAt,
});

const absentJob = (error: unknown): null => {
	if (!isNotFoundError(error)) throw error;
	return null;
};

const notFound = notFoundRefusal("Check the filterId against list_filters.");

const accountId = z.string().min(1).describe("Account from list_mailboxes");

const literalClauses = z
	.array(
		z.object({
			field: z
				.enum(FilterClauseField)
				.describe("Message attribute the clause matches"),
			value: z.string().min(1).max(256).describe("Literal text to match"),
		}),
	)
	.min(1)
	.describe("Literal clauses combined by matchOperator. Send these or rule.");

const rule = FilterRuleV1Schema.describe(
	`A Sieve-like test tree. Send this or literalClauses, never both. At most ${MAX_FILTER_RULE_LEAVES} header, address, hasWords or classification tests and ${MAX_FILTER_RULE_DEPTH} levels, counting the top test. Example: {"version":1,"test":{"test":"allof","tests":[{"test":"address","match":"Is","part":"RegistrableDomain","key":"github.com"},{"test":"not","operand":{"test":"header","match":"Contains","header":"Subject","key":"security"}}]}}`,
);

const priority = z
	.int()
	.describe(
		"Evaluation order: lower runs first; ties go to the most recently changed filter. The first matching filter with a folder decides the move, and labels add up",
	);

const stop = z
	.boolean()
	.describe(
		"When true, a message this filter matches is not evaluated against any later filter",
	);

const scope = z
	.enum(FilterScope)
	.describe("Standing runs until changed; Temporary stops at expiresAt");

const expiresAt = z
	.string()
	.describe(
		"ISO 8601 date-time with zone offset; only for a Temporary filter, e.g. 2026-12-31T23:59:59+01:00",
	);

const matchOperator = z
	.enum(FilterMatchOperator)
	.describe("And: every clause matches; Or: any clause matches");

const actionMailboxId = z
	.string()
	.min(1)
	.describe(
		`Folder from list_mailboxes to move matching mail into, or "${FILTER_NO_ACTION}"`,
	);

const actionLabelId = z
	.string()
	.min(1)
	.describe(`Label to apply to matching mail, or "${FILTER_NO_ACTION}"`);

export const registerFilterTools = (
	server: McpServer,
	deps: McpDeps,
	userId: string,
): void => {
	const accountConfigId = deriveAccountConfigId(userId);
	const organizeDeps = {
		organizeJobRequest: deps.client.organizeJobRequest,
		queue: deps.client.queues.accountFanout,
		logger: deps.logger,
	};

	server.registerTool(
		"list_filters",
		{
			description:
				"List the mail filters that act on one account: what each matches (rule, plus literalClauses when the rule is a flat list), its priority and stop, where it moves or labels mail, and whether it is on. A filter that moves mail into a folder is listed under the account that holds the folder; a filter that only labels mail, or moves it into a label's folder, is listed under every account.",
			inputSchema: { accountId },
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (args) => {
			const listed = await listAccountFilters(
				deps.client,
				accountConfigId,
				args.accountId,
			).catch(notFound);
			if (!listed.ok) return refused(listed.refusal);
			return asJson({ items: listed.value.map(toFilter) });
		},
	);

	server.registerTool(
		"create_filter",
		{
			description:
				"Create a filter that sorts new mail, and queue a job that applies it to existing mail. Match with literalClauses for a flat list, or with rule for not, nesting and exact matches. Returns the filter and the organizeJobId of that job. A target folder must be confirmed by the mail server first.",
			inputSchema: {
				accountId,
				name: z.string().min(1).max(256).describe("Name for the filter"),
				scope: scope.default(FilterScope.Standing),
				expiresAt: expiresAt.optional(),
				matchOperator: matchOperator.default(FilterMatchOperator.And),
				literalClauses: literalClauses.optional(),
				rule: rule.optional(),
				priority: priority.default(0),
				stop: stop.default(false),
				actionMailboxId: actionMailboxId.default(FILTER_NO_ACTION),
				actionLabelId: actionLabelId.default(FILTER_NO_ACTION),
			},
			annotations: FILTER_WRITE,
		},
		async ({ accountId, ...rule }) => {
			const created = await createFilter(
				{ ...deps.client, ...organizeDeps },
				{ accountConfigId, userId },
				{ accountId, filter: rule },
			).catch(notFound);
			if (!created.ok) return refused(created.refusal);
			return asJson({
				filter: toFilter(created.value.filter),
				organizeJobId: created.value.organizeJob.organizeJobId,
			});
		},
	);

	server.registerTool(
		"update_filter",
		{
			description:
				"Change a filter: its name, clauses or rule, priority, stop, target folder or label, scope, expiry, or turn it on or off. Only the fields given change. A filter whose rule has no clause form (literalClauses is empty in list_filters) changes only through rule. Set applyToExisting to also queue a job that applies the filter to existing mail; its organizeJobId is returned.",
			inputSchema: {
				accountId,
				filterId: z.string().min(1).describe("Filter from list_filters"),
				name: z.string().min(1).max(256).optional(),
				scope: scope.optional(),
				expiresAt: expiresAt.optional(),
				matchOperator: matchOperator.optional(),
				literalClauses: literalClauses.optional(),
				rule: rule.optional(),
				priority: priority.optional(),
				stop: stop.optional(),
				actionMailboxId: actionMailboxId.optional(),
				actionLabelId: actionLabelId.optional(),
				state: z
					.enum(FilterState)
					.optional()
					.describe("Active turns the filter on, Disabled turns it off"),
				applyToExisting: z
					.boolean()
					.optional()
					.describe("Also apply the filter to existing mail"),
			},
			annotations: FILTER_WRITE,
		},
		async ({ accountId, filterId, applyToExisting, ...patch }) => {
			const updated = await updateFilter(deps.client, accountConfigId, {
				accountId,
				filterId,
				patch,
			}).catch(notFound);
			if (!updated.ok) return refused(updated.refusal);
			const filter = toFilter(updated.value);
			if (!applyToExisting) return asJson({ filter });
			const job = await queueOrganizeJob(organizeDeps, {
				accountConfigId,
				userId,
				filterId,
			});
			return asJson({ filter, organizeJobId: job.organizeJobId });
		},
	);

	const organizeJobIdInput = z
		.string()
		.min(1)
		.describe(
			"organizeJobId from create_filter, update_filter, apply_filter or move_folder_messages",
		);
	const ownJob = async (organizeJobId: string) => {
		const job = await readOrganizeJob(
			deps.client.organizeJobRequest,
			organizeJobId,
		).catch(absentJob);
		return job?.accountConfigId === accountConfigId ? job : undefined;
	};
	const noJob = (organizeJobId: string) =>
		toolError(
			`Organize job not found: ${organizeJobId}. Use the organizeJobId a create_filter, update_filter, apply_filter or move_folder_messages call returned.`,
		);

	server.registerTool(
		"get_organize_job",
		{
			description:
				"Read an organize job that applies a filter to existing mail or moves a folder's messages: its state (Pending, Running, Stopping, Complete, Failed, Stopped), how many messages it matched, applied and failed so far, and the error when it failed.",
			inputSchema: {
				organizeJobId: organizeJobIdInput,
			},
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ organizeJobId }) => {
			const job = await ownJob(organizeJobId);
			return job ? asJson(toOrganizeJob(job)) : noJob(organizeJobId);
		},
	);

	server.registerTool(
		"stop_organize_job",
		{
			description:
				"Stop an organize job that is Pending or Running. A page of up to 500 messages that runs now is still finished, and the job is Stopping until then. Messages it already moved, labelled or marked stay as they are, and changes that are on their way still go through. A job that has ended stays as it is. Returns the job.",
			inputSchema: { organizeJobId: organizeJobIdInput },
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ organizeJobId }) => {
			const job = await ownJob(organizeJobId);
			return job
				? asJson(
						toOrganizeJob(
							await deps.client.organizeJobRequest.stop(organizeJobId),
						),
					)
				: noJob(organizeJobId);
		},
	);

	server.registerTool(
		"apply_filter",
		{
			description:
				"Apply a filter to existing mail now, without changing the filter. Queues the same job create_filter queues and returns its organizeJobId.",
			inputSchema: {
				accountId,
				filterId: z.string().min(1).describe("Filter from list_filters"),
			},
			annotations: FILTER_WRITE,
		},
		async ({ accountId, filterId }) => {
			const owned = await deps.client.account
				.get(accountId)
				.then((account) => ownedAccount(account, accountConfigId, "act"))
				.catch(notFound);
			if (!owned.ok) return refused(owned.refusal);
			const filter = await deps.client.filter
				.get(accountConfigId, filterId)
				.then(accept)
				.catch(notFound);
			if (!filter.ok) return refused(filter.refusal);
			const job = await queueOrganizeJob(organizeDeps, {
				accountConfigId,
				userId,
				filterId,
			});
			return asJson({ organizeJobId: job.organizeJobId, state: job.state });
		},
	);
};
