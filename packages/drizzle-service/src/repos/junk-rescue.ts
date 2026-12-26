import type { IJunkRescueRepository } from "@remit/data-ports";
import { deriveJunkRescueId } from "@remit/data-ports/id";
import { eq, exists } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { junkRescueTable } from "../schema.js";
import { inList } from "./in-list.js";
import { insertWhere } from "./sighted-mail.js";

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
		// The account goes with all its folders, and nothing finds this row after that.
		const isAccountThere = exists(
			this.db
				.select()
				.from(mailboxTable)
				.where(eq(mailboxTable.accountId, accountId)),
		);
		await insertWhere(
			this.db,
			junkRescueTable,
			[
				{
					junkRescueId: deriveJunkRescueId(accountId, contentHash),
					accountId,
					messageIdHeader: contentHash,
					createdAt: Date.now(),
				},
			],
			isAccountThere,
		).onConflictDoNothing();
	}
}
