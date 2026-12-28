import type { CalendarChangeItem } from "../types.js";

/** Reads the changes that are on their way or were put back. They are written only by the calendar store's commit. */
export interface ICalendarChangeRepository {
	/** The change of an event, or `null` when the provider has everything. */
	find(
		accountConfigId: string,
		calendarObjectId: string,
	): Promise<CalendarChangeItem | null>;
	/** Every change of a person, or of one of their accounts, oldest first. */
	list(
		accountConfigId: string,
		accountId?: string,
	): Promise<CalendarChangeItem[]>;
}
