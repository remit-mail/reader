import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { syncStores } from "../databases.js";
import { createShippedSqliteDb, sharedDatabases } from "../test-sqlite.js";
import { threadMessageLabelSuite } from "./thread-message-label.suite.js";

threadMessageLabelSuite(async () => {
	const { db, immediate, close } = createShippedSqliteDb();
	return {
		stores: syncStores(sharedDatabases({ db, immediate }), NODE_SQLITE_LIMITS),
		close: async () => close(),
	};
});
