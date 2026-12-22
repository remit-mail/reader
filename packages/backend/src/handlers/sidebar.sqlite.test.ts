import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import { queryPlan } from "@remit/drizzle-service/test-query-plan";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { sidebarSuite } from "./test-sidebar.js";

sidebarSuite("SQLite", async () => {
	const store = createShippedSqliteDb();
	return {
		repos: createSqliteRepositories(
			sharedDatabases(store),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		),
		queryPlan: async (statements) => queryPlan(store.sqlite, statements),
		close: async () => store.close(),
	};
});
