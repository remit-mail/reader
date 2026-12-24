import { openSqliteTestStores } from "../test-stores.js";
import { outboxDraftKeySuite } from "./outbox-draft-key.suite.js";

outboxDraftKeySuite(async () => {
	const { stores, close } = await openSqliteTestStores();
	return { store: stores.mail, close };
});
