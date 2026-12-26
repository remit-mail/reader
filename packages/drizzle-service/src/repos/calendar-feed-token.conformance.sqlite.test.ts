import { calendarFeedTokenRepositoryConformance } from "@remit/data-ports/conformance";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { calendarFeedTokenTable, calendarTable } from "../schema.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { savedCalendar } from "../test-sqlite.js";
import { CalendarFeedTokenRepo } from "./calendar-feed-token.js";

let close: (() => Promise<void>) | undefined;

calendarFeedTokenRepositoryConformance({
	async createRepository() {
		const { db, close: closeDb } = await createSqliteTestDb({
			calendarFeedTokens: calendarFeedTokenTable,
			calendars: calendarTable,
		});
		close = closeDb;
		const repo = new CalendarFeedTokenRepo(db as never);
		const put = repo.put.bind(repo);
		repo.put = async (input) => {
			await savedCalendar(db as never, input.calendarId);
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
