import type {
	CalendarObjectItem,
	CalendarSuggestionItem,
} from "@remit/data-ports";
import { CalendarSuggestionState } from "@remit/domain-enums";
import {
	CalendarSuggestionRepo,
	DrizzleCalendarStore,
	NODE_SQLITE_LIMITS,
	syncStore,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savedAccountConfig,
} from "@remit/drizzle-service/test-sqlite";

/** The calendar store of one Remit account in memory, with what it holds by id. */
export class TestCalendarStore extends DrizzleCalendarStore {
	private accountConfigId = "";

	static async open(accountConfigId: string): Promise<TestCalendarStore> {
		const { db, immediate } = createShippedSqliteDb();
		await savedAccountConfig(db, accountConfigId);
		const store = new TestCalendarStore(
			syncStore(db, NODE_SQLITE_LIMITS, immediate),
			new CalendarSuggestionRepo(db),
		);
		store.accountConfigId = accountConfigId;
		return store;
	}

	async objects(): Promise<Map<string, CalendarObjectItem>> {
		const calendars = await this.repos.calendarCollection.listByAccountConfig(
			this.accountConfigId,
		);
		const objects = await Promise.all(
			calendars.map(({ calendarId }) =>
				this.repos.calendarObject.listByCalendar(calendarId),
			),
		);
		return new Map(objects.flat().map((row) => [row.calendarObjectId, row]));
	}

	async suggestions(): Promise<CalendarSuggestionItem[]> {
		const pages = await Promise.all(
			Object.values(CalendarSuggestionState).map((state) =>
				this.repos.calendarSuggestion.listByState(this.accountConfigId, state, {
					endsAfter: "",
				}),
			),
		);
		return pages.flatMap(({ items }) => items);
	}
}
