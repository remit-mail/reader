/** A wall time, and the zone that it is in. Microsoft gives every time in UTC. */
export interface MicrosoftTime {
	dateTime: string;
	timeZone: string;
}

/** https://learn.microsoft.com/en-us/graph/api/resources/patternedrecurrence */
export interface MicrosoftRecurrence {
	pattern: {
		type: string;
		interval: number;
		daysOfWeek?: string[];
		firstDayOfWeek?: string;
		dayOfMonth?: number;
		month?: number;
		index?: string;
	};
	range: {
		type: string;
		startDate: string;
		endDate?: string;
		numberOfOccurrences?: number;
		recurrenceTimeZone?: string;
	};
}

interface Recipient {
	emailAddress?: { address?: string; name?: string };
}

export interface MicrosoftGuest extends Recipient {
	/** `required`, `optional` or `resource`. */
	type?: string;
	status?: { response?: string };
}

/** What a write can set. What isn't here stays as it is. */
export interface EventFields {
	subject?: string;
	body?: { contentType: "text"; content: string };
	location?: { displayName: string };
	/** `free`, `tentative` or `busy`, and in an event also another word. */
	showAs?: string;
	isAllDay?: boolean;
	start?: MicrosoftTime;
	end?: MicrosoftTime;
	recurrence?: MicrosoftRecurrence | null;
	attendees?: MicrosoftGuest[];
}

/** An event of Microsoft Graph's, with the fields that a read asks for. */
export interface MicrosoftEvent extends Required<Omit<EventFields, "body">> {
	id: string;
	/** `singleInstance`, `seriesMaster`, `occurrence` or `exception`. */
	type: string;
	changeKey: string;
	iCalUId: string;
	transactionId?: string | null;
	createdDateTime: string;
	lastModifiedDateTime: string;
	body?: { content?: string };
	sensitivity?: string;
	isCancelled?: boolean;
	isOnlineMeeting?: boolean;
	onlineMeeting?: { joinUrl?: string } | null;
	organizer?: Recipient;
	/** The person's own event, also in somebody else's calendar. */
	isOrganizer: boolean;
	responseStatus?: { response?: string };
	responseRequested?: boolean;
	/** Mostly the name that Windows has for it. */
	originalStartTimeZone: string;
	originalEndTimeZone: string;
	/** Of a date of a series: where its series has it, in UTC. */
	originalStart?: string;
	/** Of a series, and only when it is read by its id. */
	cancelledOccurrences?: string[];
	exceptionOccurrences?: MicrosoftEvent[];
}

export const EVENT_FIELDS = [
	"type",
	"changeKey",
	"iCalUId",
	"transactionId",
	"createdDateTime",
	"lastModifiedDateTime",
	"subject",
	"body",
	"location",
	"showAs",
	"sensitivity",
	"isAllDay",
	"start",
	"end",
	"originalStartTimeZone",
	"originalEndTimeZone",
	"originalStart",
	"recurrence",
	"isCancelled",
	"isOnlineMeeting",
	"onlineMeeting",
	"organizer",
	"isOrganizer",
	"attendees",
	"responseStatus",
	"responseRequested",
];
