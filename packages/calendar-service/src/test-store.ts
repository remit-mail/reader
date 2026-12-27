import type {
	CalendarObjectItem,
	CalendarSuggestionItem,
} from "@remit/data-ports";
import { CalendarSuggestionState } from "@remit/domain-enums";
import {
	CalendarSuggestionRepo,
	DrizzleCalendarStore,
	NODE_SQLITE_LIMITS,
	syncStores,
} from "@remit/drizzle-service";
import type { openD1TestStores } from "@remit/drizzle-service/test-d1";
import {
	createShippedSqliteDb,
	savedAccountConfig,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";

/** The stores a calendar suite runs against. */
export type OpenTestStores = typeof openD1TestStores;

export const openTestStores: OpenTestStores = async () => {
	const { db, immediate, close } = createShippedSqliteDb();
	return {
		stores: syncStores(sharedDatabases({ db, immediate }), NODE_SQLITE_LIMITS),
		close: async () => close(),
	};
};

/** The calendar store of one Remit account in memory, with what it holds by id. */
export class TestCalendarStore extends DrizzleCalendarStore {
	private accountConfigId = "";

	static async open(accountConfigId: string): Promise<TestCalendarStore> {
		const { app } = (await openTestStores()).stores;
		await savedAccountConfig(app.db, accountConfigId);
		const store = new TestCalendarStore(
			app,
			new CalendarSuggestionRepo(app.db),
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
