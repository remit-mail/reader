import { randomUUID } from "node:crypto";
import type { FifoQueueMessage, FifoQueueProducer } from "@remit/data-ports";

export interface SyncMailboxesEvent {
	type: "SYNC_MAILBOXES";
	eventId: string;
	timestamp: number;
	accountId: string;
	explicitRequest?: boolean;
}

interface TriggerAccountSyncInput {
	queue: FifoQueueProducer<SyncMailboxesEvent>;
	accountId: string;
	/**
	 * Set by POST /sync, whose callers ask for a sync of one named account: the
	 * refresh control, pull-to-refresh, and the web client's automatic poll
	 * (`useStaleAccountSync`) — a timer, not a person. It travels on the event
	 * and makes the worker's fan-out sync every mailbox even if one just ran.
	 * Switching the mail of an account on or off in its settings sets it too.
	 *
	 * Everything else triggers a sync as a side effect of doing something else
	 * (OAuth connect, account create, the scheduled tick), leaves this unset, and
	 * takes the freshness gate in imap-worker's sync-mailboxes handler.
	 *
	 * How often a timer may do that is bounded on the client, by the poll's own
	 * floor (`MIN_POLL_INTERVAL_MS` in the client hook, 30s) rather than by the
	 * gate: `mailboxPollIntervalSeconds` can lengthen the interval, never
	 * shorten it past that.
	 */
	explicitRequest?: boolean;
	/**
	 * Override the queue deduplication id. Defaults to the event's own
	 * id, so the queue suppresses a re-send of one event and nothing else —
	 * every manual call site (POST /sync, OAuth connect, pull-to-refresh, the
	 * client's online-poll) always enqueues. A shared, time-bucketed id instead
	 * turned SQS's 5-minute window into a rate limiter and silently discarded a
	 * sync the user asked for whenever one had run recently (issue #37). What a
	 * trigger costs is bounded in the worker's fan-out, by skipping mailboxes not
	 * worth re-enumerating — never by dropping the trigger.
	 *
	 * The scheduled-sync tick (#1247) passes `buildScheduledSyncDedupId()`,
	 * which is bucketed by the tick's own cadence: there it collapses a
	 * re-invocation of a single tick, never two ticks or a manual trigger.
	 */
	dedupId?: string;
}

/**
 * Build the scheduler's own dedup namespace, bucketed by tick interval so
 * consecutive ticks each get a fresh id (never colliding with each other)
 * while still deduping a genuine double-invocation of the same tick (e.g. a
 * retried Lambda) — see `dedupId` above.
 */
export const buildScheduledSyncDedupId = (
	accountId: string,
	now: number,
	bucketMs: number,
): string => {
	const bucket = Math.floor(now / bucketMs);
	return `SYNC_MAILBOXES:scheduled:${accountId}:${bucket}`;
};

export const buildSyncMailboxesMessage = (
	input: Omit<TriggerAccountSyncInput, "queue">,
): FifoQueueMessage<SyncMailboxesEvent> => {
	const { accountId, dedupId, explicitRequest } = input;
	const event: SyncMailboxesEvent = {
		type: "SYNC_MAILBOXES",
		eventId: randomUUID(),
		timestamp: Date.now(),
		accountId,
		...(explicitRequest && { explicitRequest }),
	};

	return {
		body: event,
		groupId: accountId,
		deduplicationId: dedupId ?? event.eventId,
	};
};

export const triggerAccountSync = async (
	input: TriggerAccountSyncInput,
): Promise<{ eventId: string; requestedAt: number }> => {
	const message = buildSyncMailboxesMessage(input);
	await input.queue.send(message);
	return { eventId: message.body.eventId, requestedAt: message.body.timestamp };
};
