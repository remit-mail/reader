import type { AcceptedSend } from "@remit/data-ports";
import type {
	CalendarJobEvent,
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
import type {
	EmptyTrashEvent,
	MessageCopyEventV3 as MessageCopyEvent,
	MessageDeleteEventV3 as MessageDeleteEvent,
	MessageMoveEventV3 as MessageMoveEvent,
} from "@remit/data-ports/mutation-events";

export type {
	EmptyTrashEvent,
	MessageCopyEvent,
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
	 * Set on the round that a round sends after itself when mail had left its
	 * folder. The account's other folders come first in the line, so by then a mail
	 * that was only moved has been followed.
	 */
	isSecondLook?: boolean;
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
}

export interface MailboxCreateEvent extends BaseEvent {
	type: "MAILBOX_CREATE";
	mailboxId: string;
	path: string;
	subscribe?: boolean;
}

export interface MailboxRenameEvent extends BaseEvent {
	type: "MAILBOX_RENAME";
	mailboxId: string;
	oldPath: string;
	newPath: string;
}

export interface MailboxDeleteEvent extends BaseEvent {
	type: "MAILBOX_DELETE";
	mailboxId: string;
	path: string;
	/** UIDVALIDITY of the folder the person asked to delete. */
	uidValidity: number;
	/** Refuse the delete while the mail server still holds mail in the folder. */
	requireEmpty: boolean;
	/** Move everything the server holds in the folder here before the delete. */
	moveMailTo: string | null;
	/** How many messages the person agreed to erase with the folder. */
	confirmedCount?: number;
}

export type MailboxManagementEvent =
	| MailboxCreateEvent
	| MailboxRenameEvent
	| MailboxDeleteEvent;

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
 * Without a marker it asks for a search: a row whose move or delete was given
 * back, because another program took the mail, is looked for in every folder
 * (#1972). For any other row it does nothing.
 *
 * With `departedFrom` it is about every mail that left that folder without Remit
 * (#1819), and `messageId` is one of them.
 *
 * `isErase` says that the person asked to erase this mail for good. Its labels
 * then don't keep the row when another row lists a copy.
 *
 * `soughtBefore`, together with `departedFrom`, makes it the second look for the
 * rows that still have these UIDs there, and for no other: a search found their mail
 * nowhere, and that was no proof yet. A folder never gives a UID out twice, so a mail
 * that came back and left again isn't one of them. Rows without a UID share the 0, so
 * each is listed by its id too. The first delivery only waits, so that the server's
 * search can catch up.
 *
 * `isMoreLeft` says that the search before this second look left mail for another
 * round of the folder, and that nothing else asks for it. One search sends it once.
 */
export interface PlacementMovePushEvent extends BaseEvent {
	type: "PLACEMENT_MOVE_PUSH";
	accountConfigId: string;
	messageId: string;
	departedFrom?: string;
	isErase?: boolean;
	soughtBefore?: { messageId: string; uid: number }[];
	isMoreLeft?: boolean;
}

/**
 * Wake-up hint for one pending flag-push marker (issue #1273, epic #1281).
 * Carries only our message id + the flag field — never a UID and never the
 * desired add/remove transition (both live on the `MessageFlagPush` marker,
 * resolved fresh at push time, epic invariant 1). Produced two ways: by
 * `FlagPushService` (remit-mailbox-service) right after a user's flag flip
 * commits locally, and by each sync round (`sync-mailboxes.ts`) for every
 * marker the server doesn't have yet. If the marker is gone by the time this is
 * processed, the handler is a no-op.
 */
export interface FlagPushEvent extends BaseEvent {
	type: "FLAG_PUSH";
	accountConfigId: string;
	messageId: string;
	flagName: string;
	/** Sync has followed all that was on the server before this time. Only a sync round knows it. */
	followedUntil?: number;
}

export interface DeleteAccountObjectsEvent {
	type: "DELETE_ACCOUNT_OBJECTS";
	accountConfigId: string;
	continuationToken?: string;
}

/** Union of all event types the worker can process (including non-IMAP ones). */
export type WorkerEvent =
	| ImapEvent
	| CalendarJobEvent
	| DeleteAccountObjectsEvent;

export type MessageManagementEvent =
	| MessageDeleteEvent
	| MessageMoveEvent
	| EmptyTrashEvent
	| MessageCopyEvent;

export type ImapEvent =
	| SyncMailboxesEvent
	| SyncMessagesEvent
	| SyncMessageBodyEvent
	| MailboxManagementEvent
	| MessageManagementEvent
	| AppendSentMessageEvent
	| PlacementMovePushEvent
	| FlagPushEvent;
