import type { CalendarChangeItem } from "../types.js";

/** Reads the open changes. They are written only by the calendar store's commit. */
export interface ICalendarChangeRepository {
	/** The open change of an event, or `null` when the provider has everything. */
	find(
		accountConfigId: string,
		calendarObjectId: string,
	): Promise<CalendarChangeItem | null>;
	/** Every open change of a person, or of one of their accounts, oldest first. */
	list(
		accountConfigId: string,
		accountId?: string,
	): Promise<CalendarChangeItem[]>;
	/** How many open changes each account of a person has. One without any isn't in it. */
	countByAccount(accountConfigId: string): Promise<Map<string, number>>;
}
