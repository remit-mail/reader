import type { RemitClient } from "@remit/backend/client";
import { SYNC_WARNING_SURFACE_ATTEMPTS } from "@remit/data-ports/sync-warning-state";
import type { Logger, MailFailureKind } from "@remit/logger";
import type { AccessTokenService } from "@remit/mail-oauth-service";
import type { ConnectionPool } from "./connection-pool.js";
import type { WorkerQueues } from "./queues.js";

export type ImapWorkerQueueName = "sync" | "calendar";

export type TokenService = AccessTokenService;

export type ImapFailureKind = MailFailureKind;

export interface WorkerMetrics {
	imapFailure: (
		operation: string,
		kind: ImapFailureKind,
		count: number,
	) => void;
}

export interface AccountObjectPage {
	keys: string[];
	nextContinuationToken: string | undefined;
}

export interface AccountObjectStore {
	list: (
		prefix: string,
		continuationToken: string | undefined,
	) => Promise<AccountObjectPage>;
	delete: (keys: string[]) => Promise<void>;
}

export interface AttemptBudgets {
	readonly body: number;
	readonly placementMove: number;
	readonly flagPush: number;
	readonly appendSent: number;
	readonly messageMove: number;
	readonly messageDelete: number;
	readonly messageCopy: number;
}

export interface ImapWorkerConfig {
	readonly attempts: AttemptBudgets;
	readonly headerBatchSize: number;
	readonly bodyBatchSize: number;
	readonly bodyProcessConcurrency: number;
	readonly bodyProcessBytesInFlight: number;
	readonly mailboxFreshnessMs: number;
	/**
	 * How long a folder rename or delete can still have a job once a later folder
	 * sync of its account runs. 0 on a queue that keeps the jobs of an account in
	 * order. On any other queue it is how long that queue keeps a job.
	 */
	readonly folderChangeOutlivesMs: number;
	/**
	 * Whether every folder is asked for mail that left its folder without Remit.
	 * Apart from the row of a copy that never landed, only that search removes a row
	 * because its mail wasn't found. While it is off such a row stays as it is, and a
	 * sync round finds it once the search is on.
	 */
	readonly isDepartedMailSearched: boolean;
	readonly workerVersion: string;
}

/**
 * How often the queue that delivered an event delivers it before it dead-letters
 * it, from that queue's own policy. Only a job that settles on its last delivery
 * asks for it.
 */
export type DeliveryLimit = () => Promise<number>;

export interface ProcessContext {
	readonly client: RemitClient<ImapWorkerQueueName>;
	readonly queues: WorkerQueues;
	readonly pool: ConnectionPool;
	readonly metrics: WorkerMetrics;
	readonly config: ImapWorkerConfig;
	readonly log: Logger;
	readonly oauth: TokenService;
	readonly accountObjects: AccountObjectStore;
}

export const DEFAULT_MAILBOX_FRESHNESS_MS = 60_000;

export const defaultImapWorkerConfig: Omit<
	ImapWorkerConfig,
	| "workerVersion"
	| "bodyBatchSize"
	| "bodyProcessConcurrency"
	| "bodyProcessBytesInFlight"
	| "folderChangeOutlivesMs"
	| "isDepartedMailSearched"
> = {
	attempts: {
		body: SYNC_WARNING_SURFACE_ATTEMPTS,
		placementMove: 3,
		flagPush: 3,
		appendSent: 3,
		messageMove: 3,
		messageDelete: 3,
		messageCopy: 3,
	},
	headerBatchSize: 200,
	mailboxFreshnessMs: DEFAULT_MAILBOX_FRESHNESS_MS,
};
