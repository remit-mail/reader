import { NODE_SQLITE_LIMITS } from "./bound-parameters.js";
import { type SqliteStores, syncStores } from "./databases.js";
import type { RepositoryDb } from "./db.js";
import { randomId } from "./id.js";
import { accountConfigTable } from "./schema/i4-account-config.js";
import {
	calendarChangeTable,
	calendarEventIndexTable,
	calendarObjectTable,
	calendarTable,
} from "./schema.js";
import { createTestDb } from "./test-db.js";
import { createSqliteTestDb } from "./test-db-sqlite.js";
import { sharedDatabases } from "./test-sqlite.js";

/** The stores a repository suite runs against, opened once per test file. */
export type OpenTestStores = () => Promise<{
	stores: SqliteStores;
	close: () => Promise<void>;
}>;

/** The whole schema on one in-memory node:sqlite handle that plays all three databases. */
export const openSqliteTestStores: OpenTestStores = async () => {
	const { db, immediate, close } = await createTestDb();
	return {
		stores: syncStores(sharedDatabases({ db, immediate }), NODE_SQLITE_LIMITS),
		close,
	};
};

/** The tables a calendar commit writes, alone on one in-memory node:sqlite handle. */
export const openCalendarSqliteTestStores: OpenTestStores = async () => {
	const { db, immediate, close } = await createSqliteTestDb({
		calendars: calendarTable,
		calendarObjects: calendarObjectTable,
		calendarEventIndexes: calendarEventIndexTable,
		calendarChanges: calendarChangeTable,
	});
	return {
		stores: syncStores(sharedDatabases({ db, immediate }), NODE_SQLITE_LIMITS),
		close,
	};
};

/** The id of a Remit account that is there, which its labels and filters need. */
export const accountConfigIn = async (db: RepositoryDb): Promise<string> => {
	const accountConfigId = randomId();
	await db.insert(accountConfigTable).values({
		accountConfigId,
		userId: accountConfigId,
		state: "active",
		createdAt: 0,
		updatedAt: 0,
	});
	return accountConfigId;
};
