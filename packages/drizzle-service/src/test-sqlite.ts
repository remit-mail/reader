import { join } from "node:path";
import type {
	IMailboxRepository,
	IThreadMessageRepository,
} from "@remit/data-ports";
import {
	SQLITE_DATABASE_ENV,
	type SqliteDatabasePaths,
	type SqliteDatabases,
} from "./databases.js";
import type { RepositoryDb } from "./db.js";
import { randomId } from "./id.js";
import {
	accountConfigTable,
	accountTable,
	calendarTable,
	mailboxTable,
	messageTable,
} from "./schema.js";
import { openMemorySqlite, openSqlite, type SqliteHandle } from "./sqlite.js";
import { statementLog } from "./test-query-plan.js";
import {
	applyMigrationSet,
	MIGRATION_SETS,
} from "./test-shipped-sqlite-schema.js";

export {
	applyMigration,
	applyMigrationSet,
} from "./test-shipped-sqlite-schema.js";

/**
 * The store a test runs against: the committed SQLite migrations, in the order
 * the migrator runs them, over the same engine a self-host deployment boots.
 * Applying the shipped DDL rather than pushing the drizzle table objects is the
 * point — a test then fails when the two drift (reader#73).
 *
 * All three sets land in the one database, which a test then hands to every
 * repo whatever database the repo runs on in a deployment. Their tables do not
 * overlap, so nothing collides.
 */
export const applyShippedMigrations = (
	sqlite: Pick<SqliteHandle, "exec">,
): void => {
	for (const set of MIGRATION_SETS) applyMigrationSet(sqlite, set);
};

/**
 * A migrated in-memory database and a drizzle handle over it, for a test that
 * wants one repo and no file to clean up.
 */
export const createShippedSqliteDb = (): SqliteHandle => {
	const handle = openMemorySqlite(statementLog);
	applyShippedMigrations(handle);
	return handle;
};

/**
 * The three database files a deployment runs on, each migrated with its own
 * set, under `directory` — and the environment pointed at them, so a
 * composition root a test builds opens them exactly as a deployment does.
 */
export const createShippedSqliteFiles = (
	directory: string,
): SqliteDatabasePaths => {
	const paths: SqliteDatabasePaths = {
		app: join(directory, "app.db"),
		mail: join(directory, "mail.db"),
		search: join(directory, "search.db"),
	};
	for (const set of MIGRATION_SETS) {
		const handle = openSqlite({
			filename: paths[set],
			mode: "create",
		});
		applyMigrationSet(handle, set);
		handle.close();
		process.env[SQLITE_DATABASE_ENV[set]] = paths[set];
	}
	return paths;
};

export const sharedDatabases = ({
	db,
	immediate,
}: Pick<SqliteHandle, "db" | "immediate">): SqliteDatabases => {
	const run = (work: () => unknown[]): unknown[] => immediate(work);
	return {
		app: db,
		mail: db,
		search: db,
		transactions: { app: run, mail: run, search: run },
	};
};

/** The row of a Remit account that nobody is removing, which all it owns needs. */
export const savedAccountConfig = async (
	db: RepositoryDb,
	accountConfigId: string = randomId(),
): Promise<string> => {
	await db
		.insert(accountConfigTable)
		.values({
			accountConfigId,
			userId: accountConfigId,
			state: "active",
			createdAt: 0,
			updatedAt: 0,
		})
		.onConflictDoNothing();
	return accountConfigId;
};

/** The row of a calendar, which its address and its tasks need. */
export const savedCalendar = async (
	db: RepositoryDb,
	calendarId: string,
): Promise<void> => {
	await db
		.insert(calendarTable)
		.values({
			calendarId,
			accountConfigId: randomId(),
			urlSegment: calendarId,
			displayName: "Calendar",
			createdAt: 0,
			updatedAt: 0,
		})
		.onConflictDoNothing();
};

type OwnedWrite = (input: { accountConfigId: string }) => Promise<unknown>;

/** Makes these methods save the row of the Remit account too. */
export const savingAccountConfig = <
	M extends string,
	R extends Record<M, unknown>,
>(
	db: RepositoryDb,
	repo: R,
	...methods: M[]
): R => {
	for (const method of methods) {
		const write = (repo[method] as OwnedWrite).bind(repo);
		const saving = async (...args: Parameters<OwnedWrite>) => {
			await savedAccountConfig(db, args[0].accountConfigId);
			return write(...args);
		};
		Object.assign(repo, { [method]: saving });
	}
	return repo;
};

/** The row of an account that nobody is removing, which its folders and messages need. */
export const savedAccount = async (
	db: RepositoryDb,
	accountId: string = randomId(),
	accountConfigId: string = randomId(),
): Promise<string> => {
	const now = Date.now();
	await db
		.insert(accountTable)
		.values({
			accountId,
			accountConfigId,
			username: "person@example.com",
			email: "person@example.com",
			syncedServices: ["Mail"],
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: "authenticated",
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();
	return accountId;
};

/** Makes `create` save the row of the account too. */
export const savingAccount = (
	db: RepositoryDb,
	mailboxes: Pick<IMailboxRepository, "create">,
): void => {
	const create = mailboxes.create.bind(mailboxes);
	mailboxes.create = async (input) => {
		await savedAccount(db, input.accountId);
		return create(input);
	};
};

/** The row of a folder that is there, which its locks need. */
export const savedFolder = async (
	db: RepositoryDb,
	mailboxId: string = randomId(),
): Promise<string> => {
	const now = Date.now();
	await db.insert(mailboxTable).values({
		mailboxId,
		accountId: randomId(),
		namespaceType: "personal",
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath: "INBOX",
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
		createdAt: now,
		updatedAt: now,
	});
	return mailboxId;
};

/** The row of a mail, which its flags and its place in a list need. */
export const savedMail = async (
	db: RepositoryDb,
	{ messageId, mailboxId }: { messageId: string; mailboxId: string },
): Promise<void> => {
	await db
		.insert(messageTable)
		.values({
			messageId,
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 1,
			internalDate: 0,
			envelopeId: randomId(),
			rootBodyPartId: randomId(),
			createdAt: 0,
			updatedAt: 0,
		})
		.onConflictDoNothing();
};

/** Makes `create` save the row of the mail too. */
export const savingMail = (
	db: RepositoryDb,
	threads: Pick<IThreadMessageRepository, "create">,
): void => {
	const create = threads.create.bind(threads);
	threads.create = async (input) => {
		await savedMail(db, input);
		return create(input);
	};
};
