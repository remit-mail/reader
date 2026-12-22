import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	syncStore,
} from "@remit/drizzle-service";
import { openD1TestStore } from "@remit/drizzle-service/test-d1";
import { createShippedSqliteDb } from "@remit/drizzle-service/test-sqlite";
import { sidebarSuite } from "./test-sidebar.js";

sidebarSuite("D1", async () => {
	const { store, queryPlan, close } = await openD1TestStore("app", "mail");
	const search = createShippedSqliteDb();
	return {
		repos: composeSqliteRepositories(
			{
				app: store,
				mail: store,
				search: syncStore(search.db, store, search.immediate),
			},
			messageObjectsInMemory(),
		),
		queryPlan,
		close: async () => {
			search.close();
			await close();
		},
	};
});
