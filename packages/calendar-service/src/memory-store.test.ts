import { calendarStoreConformance } from "@remit/data-ports/conformance";
import { base36uuid } from "@remit/data-ports/id";
import { MemoryCalendarStore } from "./memory-store.js";

const store = new MemoryCalendarStore();

calendarStoreConformance({
	createStore: async () => store,
	saveAccount: async ({ accountId, ...account }) => {
		store.accounts.set(accountId, account);
	},
	teardown: async () => {},
	makeId: () => base36uuid(),
});
