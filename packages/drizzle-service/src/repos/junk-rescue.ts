import type { IJunkRescueRepository } from "@remit/data-ports";
import { deriveJunkRescueId } from "@remit/data-ports/id";
import type { RepositoryDb } from "../db.js";
import { junkRescueTable } from "../schema.js";
import { inList } from "./in-list.js";

export class JunkRescueRepo implements IJunkRescueRepository {
	constructor(private db: RepositoryDb) {}

	async isRecorded(accountId: string, identities: string[]): Promise<boolean> {
		const rows = await this.db
			.select({ junkRescueId: junkRescueTable.junkRescueId })
			.from(junkRescueTable)
			.where(
				inList(
					junkRescueTable.junkRescueId,
					identities.map((identity) => deriveJunkRescueId(accountId, identity)),
				),
			);
		return rows.length > 0;
	}

	async record(accountId: string, contentHash: string): Promise<void> {
		await this.db
			.insert(junkRescueTable)
			.values({
				junkRescueId: deriveJunkRescueId(accountId, contentHash),
				accountId,
				messageIdHeader: contentHash,
				createdAt: Date.now(),
			})
			.onConflictDoNothing();
	}
}
