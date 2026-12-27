import type { AccountAsRead } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { and, eq, exists, isNull, ne, type SQL } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import {
	accountConfigTable,
	accountTable,
} from "../schema/i4-account-config.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageTable } from "../schema/message-data.js";
import { calendarTable } from "../schema.js";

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

/** The row of a Remit account that nobody has asked to remove. */
export const isKeptConfig = (accountConfigId: string): SQL | undefined =>
	and(
		eq(accountConfigTable.accountConfigId, accountConfigId),
		isNull(accountConfigTable.deletedAt),
	);

/** What belongs to the Remit account itself is refused from the mark on. */
export const keptConfigExists = (
	db: RepositoryDb,
	accountConfigId: string,
): SQL =>
	exists(
		db
			.select({ accountConfigId: accountConfigTable.accountConfigId })
			.from(accountConfigTable)
			.where(isKeptConfig(accountConfigId)),
	);

export const calendarExists = (db: RepositoryDb, calendarId: string): SQL =>
	exists(
		db
			.select({ calendarId: calendarTable.calendarId })
			.from(calendarTable)
			.where(eq(calendarTable.calendarId, calendarId)),
	);

/**
 * Leaves out a folder that the mail server no longer has. Its row only stays to lead
 * to the mail that still stands in it (`deleteOnceEmpty`), so a read that asks for
 * folders has to answer as if it isn't there.
 */
export const isFolderHere = ne(mailboxTable.syncStatus, MailboxSyncStatus.gone);

const folderRow = (db: RepositoryDb, condition: SQL | undefined): SQL =>
	exists(
		db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(condition),
	);

export const folderExists = (db: RepositoryDb, mailboxId: string): SQL =>
	folderRow(db, and(eq(mailboxTable.mailboxId, mailboxId), isFolderHere));

/** For a lock: the search for the mail of a folder that is gone holds one. */
export const folderHasRow = (db: RepositoryDb, mailboxId: string): SQL =>
	folderRow(db, eq(mailboxTable.mailboxId, mailboxId));

export const messageExists = (db: RepositoryDb, messageId: string): SQL =>
	exists(
		db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(eq(messageTable.messageId, messageId)),
	);
