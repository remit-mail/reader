import type {
	CreateMailboxResult,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import type { Db, RepositoryDb } from "../db.js";
import { randomId } from "../id.js";
import { messageDataSchema, messageTable } from "../schema/message-data.js";
import type { SqliteConnection, SqliteHandle } from "../sqlite.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";

/**
 * The message-data tables on a throwaway in-memory SQLite database — the
 * harness for the repos that only touch that subset.
 */
export async function createTestDb(): Promise<{
	db: Db;
	sqlite: SqliteConnection;
	exec: (sql: string) => void;
	immediate: SqliteHandle["immediate"];
	stop: () => Promise<void>;
}> {
	const { db, sqlite, exec, immediate, close } =
		await createSqliteTestDb(messageDataSchema);
	return { db, sqlite, exec, immediate, stop: close };
}

export const mailboxCreated = (result: CreateMailboxResult): MailboxItem => {
	if (result.outcome !== "Created") {
		throw new Error("The account already has a folder at that path");
	}
	return result.mailbox;
};

/** A folder for a test to save mail in, of an account that is there. Resolves its id. */
export const folderAt = async (
	mailboxes: IMailboxRepository,
	fullPath: string,
): Promise<string> => {
	const created = await mailboxes.create({
		accountId: "account",
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath,
		uidValidity: 1,
		uidNext: 1,
		highestModseq: "0",
		messageCount: 0,
		unseenCount: 0,
		deletedCount: 0,
		totalSize: 0,
		lastSyncUid: 0,
		highWaterMarkUid: 0,
		lastMessageSyncAt: 0,
		statusRefused: false,
	});
	return mailboxCreated(created).mailboxId;
};
