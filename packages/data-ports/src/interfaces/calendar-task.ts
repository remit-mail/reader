import type { CalendarTaskItem, PutCalendarTaskInput } from "../types.js";

/**
 * The tasks of `VtodoOnly` collections. Every write is one row, so there is no
 * write set: a task has no occurrence rows and no sync sequence to keep in step.
 *
 * A write holds only while its task is as it was read, and for a new one while
 * nothing has its name. Otherwise it writes nothing and throws
 * `CalendarOvertakenError`, and the caller reads again and decides again.
 */
export interface ICalendarTaskRepository {
	create(input: PutCalendarTaskInput): Promise<CalendarTaskItem>;
	replace(
		read: CalendarTaskItem,
		input: PutCalendarTaskInput,
	): Promise<CalendarTaskItem>;
	find(
		calendarId: string,
		calendarTaskId: string,
	): Promise<CalendarTaskItem | null>;
	delete(read: CalendarTaskItem): Promise<void>;
	/** Tasks due within `[fromAt, toAt)`, UTC instants, in due order. */
	listByDueRange(
		calendarId: string,
		fromAt: string,
		toAt: string,
	): Promise<CalendarTaskItem[]>;
	deleteByCalendar(calendarId: string): Promise<void>;
}
