import { openD1TestStore, openD1TestStores } from "../test-d1.js";
import { threadMessageLabelSuite } from "./thread-message-label.suite.js";

threadMessageLabelSuite(async () => {
	const { stores, close } = await openD1TestStores();
	const mail = await openD1TestStore("mail");
	return {
		stores: { ...stores, mail: mail.store },
		close: async () => {
			await mail.close();
			await close();
		},
	};
});
