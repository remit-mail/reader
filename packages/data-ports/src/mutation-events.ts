export const PATHLESS_MUTATION_EVENT_SCHEMA_VERSION = 3;

/**
 * An Empty Trash of only the messages the user confirmed. Its own version,
 * because a worker that reads version 3 would erase the whole folder. That
 * worker refuses this one and gives the messages back.
 */
export const CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION = 4;

interface MutationEvent {
	accountId: string;
	eventId: string;
	timestamp: number;
}

interface MutationEventBase extends MutationEvent {
	schemaVersion: typeof PATHLESS_MUTATION_EVENT_SCHEMA_VERSION;
}

export interface MessageDeleteEventV3 extends MutationEventBase {
	type: "MESSAGE_DELETE";
	messageId: string;
	mailboxId: string;
	uid: number;
	operation: "move_to_trash" | "permanent_delete";
	destinationMailboxId?: string;
	/**
	 * The folder's UIDVALIDITY when this event was sent. The uid names the mail
	 * only under this value. A permanent delete whose event was lost is sent
	 * again with the value the folder has by then, and the worker still erases
	 * only the mail it recognises as the row's own. An event without
	 * the value erases nothing: one queued before the field existed, or one
	 * re-sent for a row that Empty Trash marked.
	 */
	uidValidity?: number;
}

export interface MessageMoveEventV3 extends MutationEventBase {
	type: "MESSAGE_MOVE";
	messageId: string;
	sourceMailboxId: string;
	destinationMailboxId: string;
	uid: number;
}

export interface EmptyTrashEvent extends MutationEvent {
	/** The confirmed version erases only what was marked before the sweep runs. */
	schemaVersion:
		| typeof PATHLESS_MUTATION_EVENT_SCHEMA_VERSION
		| typeof CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION;
	type: "EMPTY_TRASH";
	trashMailboxId: string;
	/**
	 * The Trash folder's UIDVALIDITY at the moment the user consented. The
	 * handler compares it against what the SELECT serves: a path reused by a
	 * different folder (rename plus recreate) answers with a different value,
	 * and this is the only comparison the mutating connection cannot race.
	 */
	trashUidValidity: number;
}

export interface MessageCopyEventV3 extends MutationEventBase {
	type: "MESSAGE_COPY";
	sourceMessageId: string;
	newMessageId: string;
	sourceMailboxId: string;
	destinationMailboxId: string;
	uid: number;
}

/**
 * Queue payloads are `JSON.parse`d and cast with no validation, so the declared
 * type is a promise the queue cannot keep. A handler that cannot vouch for an
 * event's shape abandons it — treating a missing field as "skip the check"
 * makes the unverified expunge the default for every event we cannot vouch for,
 * including any future producer that forgets the field.
 */
export const isAcceptedSchemaVersion = (value: unknown): boolean =>
	value === PATHLESS_MUTATION_EVENT_SCHEMA_VERSION;

export const isAcceptedEmptyTrashVersion = (value: unknown): boolean =>
	isAcceptedSchemaVersion(value) ||
	value === CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION;

/**
 * Bring a mail to the folder that lists it. Both folders are read when the job runs, so
 * one that runs twice, late or after another one does no harm.
 */
export interface MoveMailEvent extends MutationEvent {
	type: "MOVE_MAIL";
	messageId: string;
}

/** Erase the mails of a folder that a person confirmed, which are the hidden ones. */
export interface EraseMailEvent extends MutationEvent {
	type: "ERASE_MAIL";
	mailboxId: string;
	/** Of the folder when the person confirmed. */
	uidValidity: number;
}
