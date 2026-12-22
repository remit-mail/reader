/**
 * The messages Remit moved out of spam, by content hash, and by Message-ID
 * header for a record written before the hash. A record outlives the message
 * row, which sync drops when something puts the mail back in spam.
 */
export interface IJunkRescueRepository {
	/** Whether a rescue is recorded under any of these identities. */
	isRecorded(accountId: string, identities: string[]): Promise<boolean>;

	/** Idempotent on the account and content hash. */
	record(accountId: string, contentHash: string): Promise<void>;
}
