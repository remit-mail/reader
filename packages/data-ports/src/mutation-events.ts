export const PATHLESS_MUTATION_EVENT_SCHEMA_VERSION = 3;

interface MutationEvent {
	accountId: string;
	eventId: string;
	timestamp: number;
}

interface MutationEventBase extends MutationEvent {
	schemaVersion: typeof PATHLESS_MUTATION_EVENT_SCHEMA_VERSION;
}

export interface MessageMoveEventV3 extends MutationEventBase {
	type: "MESSAGE_MOVE";
	messageId: string;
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
