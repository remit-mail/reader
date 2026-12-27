import { calendarFeedTokenRepositoryConformance } from "@remit/data-ports/conformance";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { openD1TestStores } from "../test-d1.js";
import { savedCalendar } from "../test-sqlite.js";
import { CalendarFeedTokenRepo } from "./calendar-feed-token.js";

let close: (() => Promise<void>) | undefined;

calendarFeedTokenRepositoryConformance({
	async createRepository() {
		const opened = await openD1TestStores();
		close = opened.close;
		const repo = new CalendarFeedTokenRepo(opened.stores.app.db);
		const put = repo.put.bind(repo);
		repo.put = async (input) => {
			await savedCalendar(opened.stores.app.db, input.calendarId);
			return put(input);
		};
		return repo;
	},
	teardown: async () => {
		await close?.();
	},
	makeId: () => randomId(),
	isNotFoundError: (error) => error instanceof NotFoundError,
});
