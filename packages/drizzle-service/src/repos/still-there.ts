import type { AccountAsRead } from "@remit/data-ports";
import { and, eq, exists, isNull, type SQL } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { accountTable } from "../schema/i4-account-config.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageTable } from "../schema/message-data.js";

/**
 * An account, a folder and a mail go with all their rows when a person removes
 * them, and nothing would find a row that is written for them after that. So the
 * insert of such a row looks at what it belongs to in the same statement.
 */
export const accountExists = (
	db: RepositoryDb,
	{ accountId, createdAt }: AccountAsRead,
): SQL =>
	exists(
		db
			.select({ accountId: accountTable.accountId })
			.from(accountTable)
			.where(
				and(
					eq(accountTable.accountId, accountId),
					eq(accountTable.createdAt, createdAt),
					isNull(accountTable.deletedAt),
				),
			),
	);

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
