import type { RemitClient } from "@remit/backend/client";
import { SYNC_WARNING_SURFACE_ATTEMPTS } from "@remit/data-ports/sync-warning-state";
import type { Logger, MailFailureKind } from "@remit/logger";
import type { AccessTokenService } from "@remit/mail-oauth-service";
import type { ConnectionPool } from "./connection-pool.js";
import type { WorkerQueues } from "./queues.js";

export type ImapWorkerQueueName = "sync" | "calendar" | "accountFanout";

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
	readonly appendSent: number;
}

export interface ImapWorkerConfig {
	readonly attempts: AttemptBudgets;
	readonly headerBatchSize: number;
	readonly bodyBatchSize: number;
	readonly bodyProcessConcurrency: number;
	readonly bodyProcessBytesInFlight: number;
	readonly mailboxFreshnessMs: number;
	readonly workerVersion: string;
}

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
> = {
	attempts: {
		body: SYNC_WARNING_SURFACE_ATTEMPTS,
		appendSent: 3,
	},
	headerBatchSize: 200,
	mailboxFreshnessMs: DEFAULT_MAILBOX_FRESHNESS_MS,
};
