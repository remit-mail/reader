import type { SyncWarningItem, SyncWarningKey } from "../types.js";

export interface SurfacedSyncWarnings {
	items: SyncWarningItem[];
	total: number;
}

export interface ISyncWarningRepository {
	listByMailboxId(mailboxId: string): Promise<SyncWarningItem[]>;

	/**
	 * Leaves out a Body warning when no row has its uid any more. Its record stays
	 * until the next sync of the folder, and a quiet folder can go long without one.
	 */
	listSurfacedByAccountConfigId(
		accountConfigId: string,
		minAttempts: number,
		limit: number,
	): Promise<SurfacedSyncWarnings>;

	recordFailures(keys: SyncWarningKey[]): Promise<void>;

	/**
	 * Marks the mails as asked for again, at zero failed rounds, and returns those it
	 * marked. It leaves out a mail whose warning is still being retried: an earlier
	 * job for it is on its way. A warning from before `lostBefore` has lost its job.
	 */
	claimRetry(
		keys: SyncWarningKey[],
		lostBefore: number,
	): Promise<SyncWarningItem[]>;

	deleteMany(syncWarningIds: string[]): Promise<void>;
}
