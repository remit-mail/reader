/** A day, or a moment with the zone it was planned in. */
export interface GoogleTime {
	date?: string;
	dateTime?: string;
	timeZone?: string;
}

export interface GoogleGuest {
	email?: string;
	displayName?: string;
	responseStatus?: string;
	comment?: string;
	optional?: boolean;
	resource?: boolean;
	additionalGuests?: number;
	/** This line is the calendar the event was read from. */
	self?: boolean;
	[field: string]: unknown;
}

/**
 * An event as Google's Calendar API gives it. A cancelled one can have no more
 * than its ids. Fields that aren't here are kept all the same.
 */
export interface GoogleEvent {
	id?: string;
	/** Its version. */
	etag?: string;
	iCalUID?: string;
	status?: string;
	summary?: string;
	description?: string;
	location?: string;
	start?: GoogleTime;
	end?: GoogleTime;
	/** RRULE, RDATE and EXDATE lines, as iCalendar writes them. */
	recurrence?: string[];
	recurringEventId?: string;
	/** Which date of its series this one is. */
	originalStartTime?: GoogleTime;
	transparency?: string;
	visibility?: string;
	sequence?: number;
	updated?: string;
	organizer?: { email?: string; displayName?: string; self?: boolean };
	attendees?: GoogleGuest[];
	/** Google left guests out of the list. */
	attendeesOmitted?: boolean;
	extendedProperties?: {
		private?: Record<string, string>;
		shared?: Record<string, string>;
	};
	hangoutLink?: string;
	conferenceData?: {
		entryPoints?: {
			entryPointType?: string;
			uri?: string;
			label?: string;
			[field: string]: unknown;
		}[];
		[field: string]: unknown;
	};
	[field: string]: unknown;
}
