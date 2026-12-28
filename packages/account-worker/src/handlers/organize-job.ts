import type { RemitClient } from "@remit/backend/client";
import {
	applyOrganize,
	backApplyFilter,
	buildOrganizeMatchDeps,
	isFilterJob,
	matchOrganize,
	type OrganizedPage,
	type OrganizeMatchDeps,
	type OrganizeMatchRejected,
	passOfJob,
	predicateFromJob,
} from "@remit/backend/organize";
import type { OrganizeJobRequestItem } from "@remit/data-ports";
import {
	composeSettingName,
	parseAccountSettingValue,
} from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import type { OrganizeJobEvent } from "../events.js";

export interface ProcessOrganizeJobDeps {
	client: RemitClient<"sync" | "accountFanout">;
	matchDeps?: OrganizeMatchDeps;
	pageSize?: number;
}

const STOPPED =
	"Remit stopped while this was running. What was done stays done.";
const REFUSED =
	"The mail server refused a change, so Remit stopped. What was done stays done.";

/**
 * One page of the "all like these" pass: the predicate snapshotted on the row, over its
 * source folder or its account, every requested move applied (reader #497).
 */
const runSnapshot = async (
	client: RemitClient<"sync">,
	matchDeps: OrganizeMatchDeps,
	job: OrganizeJobRequestItem,
	limit: number | undefined,
): Promise<OrganizedPage | OrganizeMatchRejected> => {
	const predicate = predicateFromJob(job);
	const match = await matchOrganize(matchDeps, job.accountConfigId, predicate, {
		...(await passOfJob(client, job, predicate)),
		limit,
	});
	if (match.rejected) return match;
	const result = await applyOrganize(
		client,
		job.accountConfigId,
		match.messageIds,
		predicate,
	);
	return {
		...result,
		rejected: null,
		matched: match.messageIds.length,
		nextPosition: match.nextPosition,
	};
};

/** Whether the mail server refused a change in this account since the job was made. */
const wasRefused = async (
	{ accountSetting }: ProcessOrganizeJobDeps["client"],
	{ accountConfigId, createdAt }: OrganizeJobRequestItem,
	accountId: string,
): Promise<boolean> => {
	const refused = await accountSetting.get(
		accountConfigId,
		composeSettingName(AccountSettingName.LastChangeRefusedAt, accountId),
	);
	return (
		refused !== null &&
		parseAccountSettingValue(
			AccountSettingName.LastChangeRefusedAt,
			refused.value,
		).value >= createdAt
	);
};

/** The next page goes behind the changes of this one, when a mail server has to follow. */
const sendNext = async (
	{ queues }: ProcessOrganizeJobDeps["client"],
	job: OrganizeJobEvent,
): Promise<void> => {
	if (!job.accountId) return queues.accountFanout.send({ body: job });
	const eventId = crypto.randomUUID();
	await queues.sync.send({
		body: {
			type: "ORGANIZE_NEXT",
			accountId: job.accountId,
			eventId,
			timestamp: Date.now(),
			job,
		},
		groupId: job.accountId,
		deduplicationId: eventId,
	});
};

/**
 * Run one page of a back-apply job (RFC 034, #1278): an "all like these" pass matches the
 * corpus against the job's snapshotted predicate; a filter job (#1354) runs the
 * named standing filter over the inbox with index-time move precedence. The row waits as
 * Pending between two pages, and is Complete after the last one.
 *
 * Reuses the shared matcher (so the applied set equals what preview returned)
 * and the idempotent apply plumbing; `appliedByFilterId` is never written and no
 * Filter row is ever created.
 *
 * Every page runs once. Whatever stops it fails the row, which says why, and the person
 * can ask for the rest again. So does a change that the mail server refused. A person can
 * stop the job, and then no next page starts.
 */
export const processOrganizeJob = async (
	event: OrganizeJobEvent,
	log: Logger,
	deps: ProcessOrganizeJobDeps,
): Promise<void> => {
	const { accountConfigId, organizeJobId, position = "", accountId } = event;
	const { client } = deps;
	const fail = (errorMessage: string) =>
		client.organizeJobRequest.update(organizeJobId, {
			state: "Failed",
			nextPosition: "",
			errorMessage,
		});

	const job = await client.organizeJobRequest.get(organizeJobId);
	const isStarted = job.state === "Running" || job.state === "Stopping";
	if (job.state !== "Pending" && !isStarted) return;
	// Whoever had this event before stopped during its page, or before it sent the next.
	const isThisPage = position === job.nextPosition;
	if (isThisPage === isStarted) {
		await fail(STOPPED);
		return;
	}
	if (!isThisPage) return;
	const { state } = await client.organizeJobRequest.update(organizeJobId, {
		state: "Running",
	});
	if (state === "Stopped") return;
	log.info(
		{ accountConfigId, organizeJobId, position },
		"Organize back-apply page started",
	);

	const run = async (): Promise<void> => {
		if (accountId && (await wasRefused(client, job, accountId))) {
			await fail(REFUSED);
			return;
		}
		const matchDeps = deps.matchDeps ?? buildOrganizeMatchDeps(client);
		const page = isFilterJob(job)
			? await backApplyFilter({ client, matchDeps }, job)
			: await runSnapshot(client, matchDeps, job, deps.pageSize);

		if (page.rejected) {
			await fail(page.rejected.message);
			log.warn(
				{ accountConfigId, organizeJobId, reason: page.rejected.reason },
				"Organize back-apply refused the job's rule",
			);
			return;
		}

		const { matched, applied, failed, failures, nextPosition } = page;
		const after = await client.organizeJobRequest.update(organizeJobId, {
			state: nextPosition ? "Pending" : "Complete",
			matchedCount: job.matchedCount + matched,
			appliedCount: job.appliedCount + applied,
			failedCount: job.failedCount + failed,
			nextPosition,
			errorMessage: job.errorMessage || (failures[0] ?? ""),
		});
		log.info(
			{
				accountConfigId,
				organizeJobId,
				filterId: job.filterId,
				matched,
				applied,
				failed,
				nextPosition,
			},
			"Organize back-apply page complete",
		);
		if (!nextPosition || after.state === "Stopped") return;
		await sendNext(client, {
			type: "OrganizeJob",
			accountConfigId,
			organizeJobId,
			position: nextPosition,
			accountId: page.queuedFor,
		});
	};
	await run().catch(async (error: unknown) => {
		await fail(error instanceof Error ? error.message : String(error));
		log.error(
			{ accountConfigId, organizeJobId, error },
			"Organize back-apply failed",
		);
	});
};
