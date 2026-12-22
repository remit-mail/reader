import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { syncStore } from "../databases.js";
import { createShippedSqliteDb } from "../test-sqlite.js";
import { threadMessageLabelSuite } from "./thread-message-label.suite.js";

threadMessageLabelSuite(async () => {
	const { db, immediate, close } = createShippedSqliteDb();
	const store = syncStore(db, NODE_SQLITE_LIMITS, immediate);
	return { mail: store, search: store, close: async () => close() };
});
