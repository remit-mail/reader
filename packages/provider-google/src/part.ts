import type { PartAddress, RemotePart } from "@remit/mail-oauth-service";
import type { GoogleEvent } from "./event.js";
import { toICalendar } from "./translate.js";

/** The private property of an event that holds the id of remit's last write. */
export const WRITE_ID = "remitWriteId";

export const writtenByOf = ({ extendedProperties }: GoogleEvent): string =>
	extendedProperties?.private?.[WRITE_ID] ?? "";

/** Google's event as the part at this address. */
export const partOf = (event: GoogleEvent, at: PartAddress): RemotePart => {
	// Of a cancelled event Google promises only its ids, and nothing is written to it.
	if (!event.etag && event.status !== "cancelled") {
		throw new Error("an event of Google's without a version");
	}
	return {
		at,
		...toICalendar(event, at.calendarId, {
			// Somebody else's date without its series is an event of its own.
			withoutSeries:
				at.recurrenceId === "" && event.recurringEventId !== undefined,
		}),
		version: event.etag ?? "",
		writtenBy: writtenByOf(event),
		original: event,
	};
};
