import type { RemitClient } from "@remit/backend/client";
import {
	applyOrganize,
	backApplyFilter,
	buildOrganizeMatchDeps,
	isFilterJob,
	matchOrganize,
	ORGANIZE_MATCH_LIMIT,
	type OrganizeMatchDeps,
	type OrganizeRejection,
	predicateFromJob,
	scopeFromJob,
} from "@remit/backend/organize";
import type { Logger } from "@remit/logger";
import type { OrganizeJobEvent } from "../events.js";

export interface ProcessOrganizeJobDeps {
	client: RemitClient<"sync">;
	matchDeps?: OrganizeMatchDeps;
	matchLimit?: number;
}

interface OrganizeOutcome {
	rejected: OrganizeRejection | null;
	matched: number;
	applied: number;
	failed: number;
	failures: string[];
	nextPosition: string;
	remainingCount: number;
}

const rejectedOutcome = (rejected: OrganizeRejection): OrganizeOutcome => ({
	rejected,
	matched: 0,
	applied: 0,
	failed: 0,
	failures: [],
	nextPosition: "",
	remainingCount: 0,
});

/**
 * The "all like these" pass: the predicate snapshotted on the row, over its
 * source folder or every folder, every requested move applied (reader #497).
 * It starts at the position the request named and reports where the
 * selection continues past its own cap.
 */
const runSnapshot = async (
	client: RemitClient<"sync">,
	matchDeps: OrganizeMatchDeps,
	job: Awaited<ReturnType<RemitClient["organizeJobRequest"]["get"]>>,
	matchLimit: number,
): Promise<OrganizeOutcome> => {
	const predicate = predicateFromJob(job);
	const scope = scopeFromJob(job);
	const match = await matchOrganize(
		matchDeps,
		job.accountConfigId,
		predicate,
		matchLimit,
		scope,
		job.startPosition,
	);
	if (match.rejected) return rejectedOutcome(match.rejected);
	const { applied, failed, failures } = await applyOrganize(
		client,
		job.accountConfigId,
		match.messageIds,
		predicate,
	);
	return {
		rejected: null,
		matched: match.messageIds.length,
		applied,
		failed,
		failures,
		nextPosition: match.nextPosition,
		remainingCount: match.remainingCount,
	};
};

/**
 * Run a back-apply job (RFC 034, #1278): an "all like these" pass matches the
 * corpus against the job's snapshotted predicate; a filter job (#1354) runs the
 * named standing filter over the inbox with index-time move precedence. Either
 * applies the action to every match in one pass, then records the counts. Mirrors the export job's lifecycle —
 * Running, then Complete/Failed — on the same fanout seam.
 *
 * Reuses the shared matcher (so the applied set equals what preview returned)
 * and the idempotent apply plumbing; `appliedByFilterId` is never written and no
 * Filter row is ever created. Both back-apply actions run here: the
 * additive label upsert and the exclusive folder move.
 *
 * It runs once. Whatever stops it fails the row, which says why, and the person can
 * ask for the rest again.
 */
export const processOrganizeJob = async (
	event: OrganizeJobEvent,
	log: Logger,
	deps: ProcessOrganizeJobDeps,
): Promise<void> => {
	const { accountConfigId, organizeJobId } = event;
	const { client } = deps;

	const job = await client.organizeJobRequest.get(organizeJobId);
	if (job.state === "Running") {
		await client.organizeJobRequest.update(organizeJobId, {
			state: "Failed",
			errorMessage:
				"Remit stopped while this was running. What was done stays done.",
		});
	}
	if (job.state !== "Pending") return;
	await client.organizeJobRequest.update(organizeJobId, { state: "Running" });
	log.info(
		{ accountConfigId, organizeJobId },
		"Organize back-apply processing started",
	);

	const run = async (): Promise<void> => {
		const matchDeps = deps.matchDeps ?? buildOrganizeMatchDeps(client);
		const outcome = isFilterJob(job)
			? await backApplyFilter(
					{ client, matchDeps },
					accountConfigId,
					job.filterId,
					job.startPosition,
				).then((result) =>
					result.rejected ? rejectedOutcome(result.rejected) : result,
				)
			: await runSnapshot(
					client,
					matchDeps,
					job,
					deps.matchLimit ?? ORGANIZE_MATCH_LIMIT,
				);

		if (outcome.rejected) {
			await client.organizeJobRequest.update(organizeJobId, {
				state: "Failed",
				matchedCount: 0,
				appliedCount: 0,
				failedCount: 0,
				remainingCount: 0,
				nextPosition: "",
				errorMessage: outcome.rejected.message,
			});
			log.warn(
				{ accountConfigId, organizeJobId, reason: outcome.rejected.reason },
				"Organize back-apply refused the job's rule; failing the job without a retry",
			);
			return;
		}

		const { matched, applied, failed, failures, remainingCount } = outcome;
		await client.organizeJobRequest.update(organizeJobId, {
			state: "Complete",
			matchedCount: matched,
			appliedCount: applied,
			failedCount: failed,
			remainingCount,
			nextPosition: outcome.nextPosition,
			errorMessage: failures[0] ?? "",
		});
		log.info(
			{
				accountConfigId,
				organizeJobId,
				filterId: job.filterId,
				matched,
				applied,
				failed,
				remainingCount,
			},
			"Organize back-apply complete",
		);
	};
	await run().catch(async (error: unknown) => {
		await client.organizeJobRequest.update(organizeJobId, {
			state: "Failed",
			errorMessage: error instanceof Error ? error.message : String(error),
		});
		log.error(
			{ accountConfigId, organizeJobId, error },
			"Organize back-apply failed",
		);
	});
};
