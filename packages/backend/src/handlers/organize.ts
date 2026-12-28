import type {
	CreateOrganizeJobResponse,
	OrganizeInput,
	OrganizeJobResponse,
	OrganizePreviewResponse,
} from "@remit/api-openapi-types";
import { FILTER_NO_ACTION } from "@remit/data-ports";
import { BadRequestError, NotFoundError } from "@remit/data-ports/errors";
import { logger } from "@remit/logger";
import {
	type OrganizeJobRequest,
	ownedAccount,
	queueOrganizeJob,
	readOrganizeJob,
} from "@remit/mailbox-service";
import type { Context } from "openapi-backend";
import type { RemitClient } from "../service/data-client.js";
import {
	organizePredicateRejection,
	predicateFromInput,
	previewOrganizeFor,
	selectionFor,
	writeSelection,
} from "../service/organize.js";
import type { QueueName } from "../service/queues.js";
import { unwrap } from "../service/refusal.js";
import type {
	HandlerContext,
	OperationHandler,
	OrganizeJobDetailOperationIds,
	OrganizeOperationIds,
} from "../types.js";

const assertAccount = async (
	client: RemitClient<never>,
	accountId: string,
	accountConfigId: string,
	mode: "read" | "act",
): Promise<void> => {
	const account = await client.account.get(accountId);
	unwrap(ownedAccount(account, accountConfigId, mode));
};

const toOrganizeJobResponse = (
	job: Awaited<ReturnType<RemitClient["organizeJobRequest"]["get"]>>,
): OrganizeJobResponse => ({
	organizeJobId: job.organizeJobId,
	accountConfigId: job.accountConfigId,
	userId: job.userId,
	state: job.state,
	filterId: job.filterId,
	matchOperator: job.matchOperator,
	literalClauses: job.literalClauses,
	actionLabelId: job.actionLabelId,
	actionMailboxId: job.actionMailboxId,
	matchedCount: job.matchedCount,
	appliedCount: job.appliedCount,
	failedCount: job.failedCount,
	errorMessage: job.errorMessage,
	createdAt: job.createdAt,
	updatedAt: job.updatedAt,
});

const START_POSITION_CONFLICT =
	"startPosition does not go with a filterId: a saved filter runs over all the mail in the inbox.";

/**
 * What a create asks the worker to run. A saved filter is named and read when
 * the job runs, so Run now and a filter's create share one path (#1354); an
 * "all like these" predicate the matcher can never honour is answered here,
 * not with a 202 the worker has to fail later (reader #463).
 */
const requestedJob = async (
	client: RemitClient<never>,
	owner: { accountConfigId: string; userId: string },
	accountId: string,
	input: OrganizeInput,
): Promise<OrganizeJobRequest> => {
	if (input.filterId) {
		if (input.startPosition) throw new BadRequestError(START_POSITION_CONFLICT);
		await client.filter.get(owner.accountConfigId, input.filterId);
		return { ...owner, filterId: input.filterId };
	}
	const startPosition = writeSelection(selectionFor(accountId, input));
	const predicate = await predicateFromInput(client, accountId, input, "job");
	const rejection = organizePredicateRejection(predicate);
	if (rejection) throw new BadRequestError(rejection.message);
	return {
		...owner,
		predicate: {
			...predicate,
			sourceMailboxId: FILTER_NO_ACTION,
			sentAfter: FILTER_NO_ACTION,
			sentBefore: FILTER_NO_ACTION,
			startPosition,
		},
	};
};

export const OrganizeOperations = {
	OrganizeOperations_createOrganizeJob: async (
		context: Context,
		ctx: HandlerContext<"accountFanout">,
	): Promise<CreateOrganizeJobResponse> => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId } = context.request.params as { accountId: string };
		const input = context.request.requestBody as OrganizeInput;

		const userId = ctx.identity.sub;

		const client = ctx.client;
		await assertAccount(client, accountId, accountConfigId, "act");

		const job = await queueOrganizeJob(
			{
				organizeJobRequest: client.organizeJobRequest,
				queue: client.queues.accountFanout,
				logger,
			},
			await requestedJob(client, { accountConfigId, userId }, accountId, input),
		);

		return {
			statusCode: 202,
			organizeJobId: job.organizeJobId,
			state: job.state,
		};
	},

	OrganizeOperations_previewOrganize: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<OrganizePreviewResponse> => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { accountId } = context.request.params as { accountId: string };
		const input = context.request.requestBody as OrganizeInput;

		return previewOrganizeFor(ctx.client, accountConfigId, accountId, input);
	},
} satisfies Record<
	OrganizeOperationIds,
	OperationHandler<OrganizeOperationIds, QueueName>
>;

/** The job a request names, when it is one of this person. */
const ownJob = async (
	context: Context,
	{ client, identity }: HandlerContext,
	mode: "read" | "act",
) => {
	const { accountId, organizeJobId } = context.request.params as {
		accountId: string;
		organizeJobId: string;
	};
	await assertAccount(client, accountId, identity.accountConfigId, mode);
	const job = await readOrganizeJob(client.organizeJobRequest, organizeJobId);
	if (job.accountConfigId !== identity.accountConfigId) {
		throw new NotFoundError(`Organize job not found: ${organizeJobId}`);
	}
	return job;
};

export const OrganizeJobDetailOperations = {
	OrganizeJobDetailOperations_getOrganizeJob: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<OrganizeJobResponse> =>
		toOrganizeJobResponse(await ownJob(context, ctx, "read")),

	OrganizeJobDetailOperations_stopOrganizeJob: async (
		context: Context,
		ctx: HandlerContext,
	): Promise<OrganizeJobResponse> => {
		const { organizeJobId } = await ownJob(context, ctx, "act");
		return toOrganizeJobResponse(
			await ctx.client.organizeJobRequest.stop(organizeJobId),
		);
	},
} satisfies Record<
	OrganizeJobDetailOperationIds,
	OperationHandler<OrganizeJobDetailOperationIds, QueueName>
>;
