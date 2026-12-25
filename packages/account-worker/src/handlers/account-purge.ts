import type { Logger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type {
	AccountDataPurgeEvent,
	AccountDataPurgeFinalizeEvent,
} from "../events.js";
import { mailPagesOf } from "../mail-pages.js";

export interface ProcessPurgeFanoutDeps {
	enqueueFinalize: (event: AccountDataPurgeFinalizeEvent) => Promise<void>;
	services: CascadeServices;
}

/**
 * Message subtrees carried per finalize job. Each item is two ids (~70 bytes of
 * JSON), so 100 stays far under the 256 KB SQS limit, and the worker's per-item
 * `describe()` + batched delete for 100 subtrees fits well inside its timeout.
 */
export const SUBTREE_BATCH_SIZE = 100;

/**
 * Fanout step of the per-account purge. Reads the account's mail in pages and
 * hands each page to the finalize worker as `subtrees` batches, then sends one
 * `container` leftover. No self-loop, no recursion: the producer enqueues all
 * the work and the worker only ever consumes (#1069).
 *
 * The container deletes the mail that is still there itself, whether or not the
 * batches ran, so the jobs need no order. The batches are there because a job
 * has a time limit: a very large mailbox could use up the tries of a single one.
 *
 * Runs in the fanout worker. Scoped entirely to `accountId`; the AccountConfig,
 * its sibling accounts and the tenant-shared Address rows are untouched. The
 * container leftover deletes the soft-deleted account row last.
 *
 * Replay-safe: it only reads, and the worker's deletes are no-ops on rows that
 * are gone already, so a run that was cut off starts again from the first page.
 */
export const processAccountDataPurge = async (
	event: AccountDataPurgeEvent,
	log: Logger,
	{ services, enqueueFinalize }: ProcessPurgeFanoutDeps,
): Promise<void> => {
	const { accountId, accountConfigId } = event;
	const [account] = await services.accountService.get([accountId]);
	if (account === undefined) {
		log.info(
			{ accountConfigId, accountId },
			"Account purge fanout: account already gone — no-op",
		);
		return;
	}

	let subtreeCount = 0;
	for await (const page of mailPagesOf(services, [accountId])) {
		for (let i = 0; i < page.length; i += SUBTREE_BATCH_SIZE) {
			await enqueueFinalize({
				type: "FinalizeAccountDataPurge",
				kind: "subtrees",
				accountId,
				accountConfigId,
				items: page
					.slice(i, i + SUBTREE_BATCH_SIZE)
					.map(({ threadMessageId, messageId }) => ({
						threadMessageId,
						messageId,
					})),
			});
		}
		subtreeCount += page.length;
	}
	await enqueueFinalize({
		type: "FinalizeAccountDataPurge",
		kind: "container",
		accountId,
		accountConfigId,
	});
	log.info(
		{ accountConfigId, accountId, subtreeCount },
		"Enqueued per-account purge subtree batches + container leftover",
	);
};
