import type { RemitClient } from "@remit/backend/client";
import { SYNC_WARNING_SURFACE_ATTEMPTS } from "@remit/data-ports/sync-warning-state";
import type { Logger, MailFailureKind } from "@remit/logger";
import type {
	AccessTokenService,
	ProviderList,
} from "@remit/mail-oauth-service";
import type { ConnectionPool } from "./connection-pool.js";
import type { WorkerQueues } from "./queues.js";

export type ImapWorkerQueueName = "sync";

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
	readonly workerVersion: string;
}

/**
 * How often the queue that delivered an event delivers it before it dead-letters
 * it, from that queue's own policy. Only a create asks for it.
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
	/** Every provider this host knows, for the calendar part of each. */
	readonly providers: ProviderList;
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
