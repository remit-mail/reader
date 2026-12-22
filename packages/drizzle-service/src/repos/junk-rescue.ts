import type { IJunkRescueRepository } from "@remit/data-ports";
import { deriveJunkRescueId } from "@remit/data-ports/id";
import { eq } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { junkRescueTable } from "../schema.js";

export class JunkRescueRepo implements IJunkRescueRepository {
	constructor(private db: RepositoryDb) {}

	async isRecorded(
		accountId: string,
		messageIdHeader: string,
	): Promise<boolean> {
		const rows = await this.db
			.select({ junkRescueId: junkRescueTable.junkRescueId })
			.from(junkRescueTable)
			.where(
				eq(
					junkRescueTable.junkRescueId,
					deriveJunkRescueId(accountId, messageIdHeader),
				),
			);
		return rows.length > 0;
	}

	async record(accountId: string, messageIdHeader: string): Promise<void> {
		await this.db
			.insert(junkRescueTable)
			.values({
				junkRescueId: deriveJunkRescueId(accountId, messageIdHeader),
				accountId,
				messageIdHeader,
				createdAt: Date.now(),
			})
			.onConflictDoNothing();
	}
}
