import { eq, exists, type SQL } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageTable } from "../schema/message-data.js";

/**
 * A folder and a mail go with all their rows when a person removes them or their
 * account, and nothing would find a row that is written for them after that. So
 * the insert of such a row looks at the folder or the mail in the same statement.
 */
export const folderExists = (db: RepositoryDb, mailboxId: string): SQL =>
	exists(
		db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, mailboxId)),
	);

export const messageExists = (db: RepositoryDb, messageId: string): SQL =>
	exists(
		db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(eq(messageTable.messageId, messageId)),
	);
