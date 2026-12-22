import { syncStore } from "../databases.js";
import { openD1TestStore } from "../test-d1.js";
import { createShippedSqliteDb } from "../test-sqlite.js";
import { threadMessageLabelSuite } from "./thread-message-label.suite.js";

threadMessageLabelSuite(async () => {
	const mail = await openD1TestStore("mail");
	const search = createShippedSqliteDb();
	return {
		mail: mail.store,
		search: syncStore(search.db, mail.store, search.immediate),
		close: async () => {
			search.close();
			await mail.close();
		},
	};
});
