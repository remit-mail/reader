import type { AcceptedSend } from "@remit/data-ports";
import type {
	CalendarJobEvent,
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
import type {
	EmptyTrashEvent,
	MessageDeleteEventV3 as MessageDeleteEvent,
	MessageMoveEventV3 as MessageMoveEvent,
} from "@remit/data-ports/mutation-events";
import type { MailboxManagementEvent } from "@remit/mailbox-service";

export type {
	EmptyTrashEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PushCalendarChangeEvent,
	SyncCalendarEvent,
};

export interface BaseEvent {
	accountId: string;
	eventId: string; // Idempotency key
	timestamp: number; // Unix timestamp
}

export interface SyncMailboxesEvent extends BaseEvent {
	type: "SYNC_MAILBOXES";
	/**
	 * Set by POST /sync — the only trigger a person asks for by name. It makes
	 * the fan-out sync every mailbox, skipping the freshness gate that keeps
	 * incidental triggers (account create, OAuth connect, the scheduled tick) from
	 * re-enumerating folders that were just enumerated.
	 */
	explicitRequest?: boolean;
}

export interface SyncMessagesEvent extends BaseEvent {
	type: "SYNC_MESSAGES";
	mailboxId: string;
	fullSync?: boolean; // If true, ignore lastSyncUid
	/**
	 * The ids of the mails that the round before this one missed on the server. This
	 * round removes those that are still missing, and a mail that it misses for the
	 * first time waits for one more round. The rounds of the folders that such a mail
	 * can have moved to come in between.
	 */
	missed?: string[];
}

/**
 * A message to body-sync, carrying the UID resolved at envelope-sync time so
 * the consumer can issue one ranged FETCH without a per-message DDB lookup.
 */
export interface SyncMessageBodyTarget {
	messageId: string;
	uid: number;
}

export interface SyncMessageBodyEvent extends BaseEvent {
	type: "SYNC_MESSAGE_BODY";
	mailboxId: string;
	/**
	 * Message ids to sync. Always present for backward compatibility; the
	 * consumer falls back to this list (looking up each UID) when `messages`
	 * is absent.
	 */
	messageIds: string[];
	/**
	 * Preferred shape: messageId+uid pairs. When present, the consumer skips the
	 * per-message UID lookup and fetches the whole batch in one ranged FETCH.
	 * Optional so older in-flight events (ids only) still process.
	 */
	messages?: SyncMessageBodyTarget[];
	/**
	 * Set when `bodyStorageKey` is set but the storage object is missing: by the
	 * read-miss re-arm cue (`BodySyncQueueService.requestBodySync`), and by a copy
	 * of all mail that finds no text. Tells the consumer to ask the storage, and not
	 * the row, whether the body is stored, and to re-fetch + rewrite it when it is
	 * gone — otherwise stale metadata (key set, object gone) makes the read-miss
	 * retry loop forever, since the bulk skip guard would keep treating the message
	 * as already synced. Optional so older in-flight events (no force) keep the
	 * original skip behavior.
	 */
	force?: boolean;
	/**
	 * Set on the one job per account that fetches texts of old mail. Without it a job
	 * leaves its old mail to that one. When the job is done, it asks for the next.
	 */
	isOldMail?: true;
	/** See `BodySyncFolder`. A job that can't tell what is new leaves it out. */
	newFromUid?: number;
}

/**
 * Event for appending a sent message to the Sent mailbox via IMAP APPEND, or for
 * finding the copy that the server filed there itself.
 */
export interface AppendSentMessageEvent extends BaseEvent {
	type: "APPEND_SENT_MESSAGE";
	outboxMessageId: string;
	/**
	 * What the mail server said to the send. The job is queued before the row says
	 * `sent`, so its handler writes that too. A job from before the field has none.
	 */
	accepted?: AcceptedSend;
	/**
	 * `contentHashOf` the mail as it went out, over `SENT_COPY_HEADERS`, when the
	 * server that took it files a copy in Sent by itself. Then that copy is looked for, and none is stored.
	 */
	filedContentHash?: string;
}

/**
 * Drains one pending placement-move marker (issue #1271, epic #1281) to
 * IMAP. Deliberately carries no UID and no destination — both are resolved
 * fresh from the Message row and the `MessagePlacementMove` marker at push
 * time (epic invariant 1), so this event stays valid across any amount of
 * queue delay or an unrelated UIDVALIDITY rebuild (#1272).
 *
 * Without a marker there is nothing to do.
 */
export interface PlacementMovePushEvent extends BaseEvent {
	type: "PLACEMENT_MOVE_PUSH";
	accountConfigId: string;
	messageId: string;
}

/**
 * One read, star or spam mark to send to the mail server. The change itself is on
 * its `MessageFlagPush` row.
 */
export interface FlagPushEvent extends BaseEvent {
	type: "FLAG_PUSH";
	accountConfigId: string;
	messageId: string;
	flagName: string;
}

export interface DeleteAccountObjectsEvent {
	type: "DELETE_ACCOUNT_OBJECTS";
	accountConfigId: string;
	continuationToken?: string;
}

/** On a job that is sent again, by `runLater` or by the scheduler. */
export interface TriedBefore {
	triedBefore?: true;
}

/** Union of all event types the worker can process (including non-IMAP ones). */
export type WorkerEvent =
	| ImapEvent
	| CalendarJobEvent
	| DeleteAccountObjectsEvent;

export type MessageManagementEvent =
	| MessageDeleteEvent
	| MessageMoveEvent
	| EmptyTrashEvent;

export type ImapEvent =
	| SyncMailboxesEvent
	| SyncMessagesEvent
	| SyncMessageBodyEvent
	| MailboxManagementEvent
	| MessageManagementEvent
	| AppendSentMessageEvent
	| PlacementMovePushEvent
	| FlagPushEvent;
