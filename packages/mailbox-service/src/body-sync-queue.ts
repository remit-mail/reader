import { randomUUID } from "node:crypto";
import type { QueueProducer } from "@remit/data-ports";

/**
 * SYNC_MESSAGE_BODY event structure (matches remit-imap-worker/events.ts). The
 * consumer falls back to `messageIds` when `messages` (id+uid pairs) is absent.
 */
export interface SyncMessageBodyTarget {
	messageId: string;
	uid: number;
}

export interface SyncMessageBodyEvent {
	type: "SYNC_MESSAGE_BODY";
	eventId: string;
	timestamp: number;
	accountId: string;
	mailboxId: string;
	messageIds: string[];
	messages?: SyncMessageBodyTarget[];
	/**
	 * Always true for this read-miss re-arm cue: the caller only reaches
	 * `requestBodySync` when a `/content` read found `bodyStorageKey` set but
	 * the storage object missing, so the worker must bypass its "already
	 * stored" skip guard and re-fetch even though the DB row is stale.
	 */
	force: true;
}

export interface BodySyncQueueLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: BodySyncQueueLogger = {
	info: () => {},
	error: () => {},
};

export interface BodySyncQueueConfig {
	queue: QueueProducer<SyncMessageBodyEvent>;
	logger?: BodySyncQueueLogger;
}

export interface RequestBodySyncInput {
	accountId: string;
	mailboxId: string;
	messageId: string;
	/** UID resolved at read time so the worker issues one FETCH without a lookup. */
	uid?: number;
}

/** How long a repair has before a read may ask for another one. */
const REPAIR_PAUSE_MS = 60_000;

/**
 * Re-arms the body-sync cue for a single message from the read path.
 *
 * The worker emits SYNC_MESSAGE_BODY during metadata sync; this service lets the
 * API re-emit that cue on demand when a body-fetch finds the storage object
 * missing (never synced, or lost). The subsequent client retry then resolves
 * once the worker has stored the body.
 *
 * A queue-send failure never rejects: the read path already returns a retryable
 * 202 to the caller, and a rejection here would land on the shared API event
 * loop and fail an unrelated in-flight request. It is logged loudly with an
 * alertable field instead.
 */
export class BodySyncQueueService {
	private queue: QueueProducer<SyncMessageBodyEvent>;
	private log: BodySyncQueueLogger;
	private readonly askedAt = new Map<string, number>();

	constructor(config: BodySyncQueueConfig) {
		this.queue = config.queue;
		this.log = config.logger ?? noopLogger;
	}

	requestBodySync = async (input: RequestBodySyncInput): Promise<void> => {
		const { accountId, mailboxId, messageId, uid } = input;
		const now = Date.now();
		for (const [id, at] of this.askedAt) {
			if (now - at >= REPAIR_PAUSE_MS) this.askedAt.delete(id);
		}
		if (this.askedAt.has(messageId)) return;
		this.askedAt.set(messageId, now);
		const event: SyncMessageBodyEvent = {
			type: "SYNC_MESSAGE_BODY",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			mailboxId,
			messageIds: [messageId],
			...(uid !== undefined && { messages: [{ messageId, uid }] }),
			force: true,
		};

		await this.queue
			.send({ body: event })
			.then(() => {
				this.log.info(
					{ eventId: event.eventId, accountId, mailboxId, messageId },
					"Re-armed SYNC_MESSAGE_BODY cue",
				);
			})
			.catch((error: unknown) => {
				this.log.error(
					{
						alert: "body_sync_cue_enqueue_failed",
						eventId: event.eventId,
						accountId,
						mailboxId,
						messageId,
						errorName: (error as { name?: string })?.name,
						errorCode:
							(error as { Code?: string })?.Code ??
							(error as { code?: string })?.code,
					},
					"Failed to re-arm SYNC_MESSAGE_BODY cue (read path returned a retryable 202)",
				);
			});
	};
}
