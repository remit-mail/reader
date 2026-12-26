import type { PartAddress, RemotePart } from "@remit/mail-oauth-service";
import type { GoogleEvent } from "./event.js";
import { toICalendar } from "./translate.js";

/**
 * With the writer behind it, the private property of an event that holds the id
 * of their last write. Google takes names of 44 characters at most.
 */
export const WRITE_ID = "remitWriteId";

export const writtenByOf = ({
	extendedProperties,
}: GoogleEvent): RemotePart["writtenBy"] =>
	Object.fromEntries(
		Object.entries(extendedProperties?.private ?? {})
			.filter(([name]) => name.startsWith(WRITE_ID))
			.map(([name, writeId]) => [name.slice(WRITE_ID.length), writeId]),
	);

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
		...(event.updated && { changedAt: Date.parse(event.updated) }),
		writtenBy: writtenByOf(event),
		original: event,
	};
};
