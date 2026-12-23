import { openD1TestStore } from "../test-d1.js";
import { threadMessageLabelSuite } from "./thread-message-label.suite.js";

threadMessageLabelSuite(async () => {
	const { store, close } = await openD1TestStore("mail", "search");
	return { mail: store, search: store, close };
});
