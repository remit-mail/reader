import type { Logger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type {
	AccountDataPurgeEvent,
	AccountDataPurgeFinalizeEvent,
	AccountDataPurgeSubtreeItem,
} from "../events.js";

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
 * Enqueue the destructive purge work: every `subtrees` batch, then exactly one
 * `container` leftover. The container deletes the mail that is still there
 * itself, whether or not the batches ran, so the jobs need no order. The batches
 * are there because a job has a time limit: a very large mailbox could use up
 * the tries of a single one. A replay enqueues them again, and the worker's
 * deletes are no-ops on already-gone rows.
 */
const enqueuePurgeFinalize = async (
	send: ProcessPurgeFanoutDeps["enqueueFinalize"],
	accountId: string,
	accountConfigId: string,
	items: AccountDataPurgeSubtreeItem[],
): Promise<void> => {
	for (let i = 0; i < items.length; i += SUBTREE_BATCH_SIZE) {
		await send({
			type: "FinalizeAccountDataPurge",
			kind: "subtrees",
			accountId,
			accountConfigId,
			items: items.slice(i, i + SUBTREE_BATCH_SIZE),
		});
	}

	await send({
		type: "FinalizeAccountDataPurge",
		kind: "container",
		accountId,
		accountConfigId,
	});
};

/**
 * Fanout step of the per-account purge. Reads the account's ThreadMessage
 * manifest (`pk = accountConfigId`, scoped to this account's mailbox set) —
 * since the threading-visibility fix every persisted Message has exactly one
 * manifest row, so the partition is a complete, describe-free index of the
 * account's messages. Hands the destructive DDB+S3+CloudFront work to the
 * finalize worker as a stream of jobs (subtree batches + one container
 * leftover). No self-loop, no recursion: the producer
 * enqueues all the work and the worker only ever consumes (#1069).
 *
 * Runs in the fanout worker. Scoped entirely to `accountId`; the AccountConfig,
 * its sibling accounts and the tenant-shared Address rows are untouched. The
 * container leftover deletes the soft-deleted account row last.
 *
 * Replay-safe: the manifest read is read-only and the finalize enqueues are
 * idempotent. A redelivery after the account's rows are gone reads
 * an empty manifest and enqueues only a container leftover that no-ops.
 */
export const processAccountDataPurge = async (
	event: AccountDataPurgeEvent,
	log: Logger,
	deps: ProcessPurgeFanoutDeps,
): Promise<void> => {
	const { accountId, accountConfigId } = event;
	const { services } = deps;

	let mailboxIds: Set<string>;
	try {
		const account = await services.accountService.describe(accountId);
		mailboxIds = new Set(account.mailbox.map((m) => m.mailboxId));
	} catch (error) {
		if ((error as { name?: string })?.name === "NotFoundError") {
			log.info(
				{ accountConfigId, accountId },
				"Account purge fanout: account already gone — no-op",
			);
			return;
		}
		throw error;
	}

	const manifest =
		await services.threadMessageService.listAllByAccount(accountConfigId);
	const items: AccountDataPurgeSubtreeItem[] = manifest
		.filter((tm) => mailboxIds.has(tm.mailboxId))
		.map((tm) => ({
			threadMessageId: tm.threadMessageId,
			messageId: tm.messageId,
		}));

	await enqueuePurgeFinalize(
		deps.enqueueFinalize,
		accountId,
		accountConfigId,
		items,
	);
	log.info(
		{
			accountConfigId,
			accountId,
			subtreeCount: items.length,
			batchCount: Math.ceil(items.length / SUBTREE_BATCH_SIZE),
		},
		"Enqueued per-account purge subtree batches + container leftover",
	);
};
