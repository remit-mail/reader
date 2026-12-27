import { NODE_SQLITE_LIMITS } from "./bound-parameters.js";
import { type SqliteStores, syncStores } from "./databases.js";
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

/** The tables a calendar commit writes or needs, alone on one in-memory node:sqlite handle. */
export const openCalendarSqliteTestStores: OpenTestStores = async () => {
	const { db, immediate, close } = await createSqliteTestDb({
		accountConfigs: accountConfigTable,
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
