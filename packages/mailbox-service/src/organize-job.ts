import {
	type CreateOrganizeJobRequestInput,
	FILTER_NO_ACTION,
	filterRuleFromClauses,
	type IOrganizeJobRequestRepository,
	type OrganizeJobEvent,
	type OrganizeJobRequestItem,
	type QueueProducer,
} from "@remit/data-ports";
import { FilterMatchOperator } from "@remit/domain-enums";
import { LOST_AFTER_MILLIS } from "./change-mail.js";

const ORGANIZE_JOB_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface OrganizeJobOwner {
	accountConfigId: string;
	userId: string;
}

export type OrganizeJobPredicate = Pick<
	CreateOrganizeJobRequestInput,
	| "rule"
	| "sourceMailboxId"
	| "sentAfter"
	| "sentBefore"
	| "actionLabelId"
	| "actionMailboxId"
	| "startPosition"
>;

export type OrganizeJobRequest = OrganizeJobOwner &
	({ predicate: OrganizeJobPredicate } | { filterId: string });

export interface OrganizeJobLogger {
	info(obj: Record<string, unknown>, msg: string): void;
}

export interface OrganizeJobDeps {
	organizeJobRequest: Pick<IOrganizeJobRequestRepository, "create">;
	queue: QueueProducer<OrganizeJobEvent>;
	logger: OrganizeJobLogger;
}

const jobColumns = (
	request: OrganizeJobRequest,
): Omit<CreateOrganizeJobRequestInput, keyof OrganizeJobOwner | "ttl"> => {
	if ("filterId" in request) {
		return {
			filterId: request.filterId,
			rule: filterRuleFromClauses({
				matchOperator: FilterMatchOperator.And,
				literalClauses: [],
			}),
			actionLabelId: FILTER_NO_ACTION,
			actionMailboxId: FILTER_NO_ACTION,
			sourceMailboxId: FILTER_NO_ACTION,
			sentAfter: FILTER_NO_ACTION,
			sentBefore: FILTER_NO_ACTION,
			startPosition: "",
		};
	}
	return { filterId: FILTER_NO_ACTION, ...request.predicate };
};

const GOES_ON: readonly string[] = ["Pending", "Running", "Stopping"];

/**
 * Reads a job. When nothing happened to it for an hour, the message that would go on
 * with it is lost, so the job ends here.
 */
export const readOrganizeJob = async (
	jobs: Pick<IOrganizeJobRequestRepository, "get" | "update">,
	organizeJobId: string,
): Promise<OrganizeJobRequestItem> => {
	const job = await jobs.get(organizeJobId);
	const isLost =
		GOES_ON.includes(job.state) &&
		job.updatedAt < Date.now() - LOST_AFTER_MILLIS;
	if (!isLost) return job;
	return jobs.update(organizeJobId, {
		state: "Failed",
		nextPosition: "",
		errorMessage:
			"Remit stopped while this was running. What was done stays done.",
	});
};

// A filter job names only the filter; the worker reads it when it runs.
export const queueOrganizeJob = async (
	deps: OrganizeJobDeps,
	request: OrganizeJobRequest,
): Promise<OrganizeJobRequestItem> => {
	const job = await deps.organizeJobRequest.create({
		accountConfigId: request.accountConfigId,
		userId: request.userId,
		...jobColumns(request),
		ttl: Math.floor(Date.now() / 1000) + ORGANIZE_JOB_TTL_SECONDS,
	});

	await deps.queue.send({
		body: {
			type: "OrganizeJob",
			accountConfigId: job.accountConfigId,
			organizeJobId: job.organizeJobId,
		},
	});

	deps.logger.info(
		{
			accountConfigId: job.accountConfigId,
			organizeJobId: job.organizeJobId,
			filterId: job.filterId,
		},
		"Organize back-apply job initiated",
	);
	return job;
};
