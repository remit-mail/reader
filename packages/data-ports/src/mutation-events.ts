interface MutationEvent {
	accountId: string;
	eventId: string;
	timestamp: number;
}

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
