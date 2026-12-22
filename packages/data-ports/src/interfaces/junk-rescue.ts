/**
 * The messages Remit moved out of spam, by Message-ID header, or by a hash of
 * the content for mail without one. A record outlives the message row, which
 * sync drops when something puts the mail back in spam.
 */
export interface IJunkRescueRepository {
	isRecorded(accountId: string, messageIdHeader: string): Promise<boolean>;

	/** Idempotent on the account and header. */
	record(accountId: string, messageIdHeader: string): Promise<void>;
}
