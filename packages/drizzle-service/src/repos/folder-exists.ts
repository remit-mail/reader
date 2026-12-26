import { eq, exists, type SQL } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { mailboxTable } from "../schema/i4-mailbox.js";

/**
 * A folder goes with all its rows when a person removes it or its account, and
 * nothing would find a row that a job wrote for it after that.
 */
export const folderExists = (db: RepositoryDb, mailboxId: string): SQL =>
	exists(
		db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, mailboxId)),
	);
