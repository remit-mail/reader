import type { CalendarObjectItem, ICalendarStore } from "@remit/data-ports";
import {
	type PutCalendarObjectInput,
	prepareCalendarObject,
	readWrittenObject,
} from "./put.js";

/** Puts an event into a calendar for a test, and gives back what is stored. */
export const storeEvent = async (
	store: ICalendarStore,
	input: PutCalendarObjectInput,
): Promise<CalendarObjectItem> => {
	const collection = await store.repos.calendarCollection.get(
		input.accountConfigId,
		input.calendarId,
	);
	const write = await prepareCalendarObject(collection, input);
	if (!write.ok) throw new Error(write.error.message);
	await store.commit([write.value]);
	return readWrittenObject(store, write.value);
};
