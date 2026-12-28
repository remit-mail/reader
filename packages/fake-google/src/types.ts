import type {
	SharedControls,
	SignInAnswer as SharedSignInAnswer,
} from "@remit/fake-provider/client";

export type {
	Failure,
	MailServerAddress,
	MailServers,
	MailStore,
	SeenRequest,
	SentMail,
} from "@remit/fake-provider/client";

export interface EventTime {
	date?: string;
	dateTime?: string;
	timeZone?: string;
}

export interface Attendee {
	email: string;
	displayName?: string;
	responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
	comment?: string;
	optional?: boolean;
	resource?: boolean;
	additionalGuests?: number;
	organizer?: boolean;
	self?: boolean;
}

/** What a write can set on an event. */
export interface EventFields {
	summary?: string;
	description?: string;
	location?: string;
	status?: "confirmed" | "tentative" | "cancelled";
	start?: EventTime;
	end?: EventTime;
	recurrence?: string[];
	attendees?: Attendee[];
	organizer?: { email: string; displayName?: string; self?: boolean };
	iCalUID?: string;
	sequence?: number;
	transparency?: string;
	visibility?: string;
	colorId?: string;
	eventType?: string;
	reminders?: unknown;
	source?: unknown;
	attachments?: unknown[];
	conferenceData?: Record<string, unknown>;
	extendedProperties?: {
		private?: Record<string, string>;
		shared?: Record<string, string>;
	};
	anyoneCanAddSelf?: boolean;
	guestsCanInviteOthers?: boolean;
	guestsCanModify?: boolean;
	guestsCanSeeOtherGuests?: boolean;
	recurringEventId?: string;
	originalStartTime?: EventTime;
}

export interface GoogleEvent extends EventFields {
	kind: "calendar#event";
	id: string;
	etag: string;
	status: "confirmed" | "tentative" | "cancelled";
	htmlLink?: string;
	created?: string;
	updated?: string;
	creator?: { email: string; self?: boolean };
}

export interface CalendarEntry {
	id: string;
	summary?: string;
	/** What the person calls it. */
	summaryOverride?: string;
	timeZone?: string;
	accessRole?:
		| "owner"
		| "writer"
		| "writerWithoutPrivateAccess"
		| "reader"
		| "freeBusyReader";
	selected?: boolean;
	hidden?: boolean;
	backgroundColor?: string;
	foregroundColor?: string;
}

/** Whose calendar. Without `calendar` it is the person's own, the primary one. */
export interface Place {
	account: string;
	calendar?: string;
}

/** What the person does on Google's consent page. */
export interface SignInAnswer extends SharedSignInAnswer {
	/** Permissions the person takes the tick off. */
	untick?: string[];
	withoutRefreshToken?: boolean;
}

/** A mail that Google sent to somebody because of a write over the API. */
export interface GuestMessage {
	to: string;
	kind: "Invitation" | "Update" | "Cancellation" | "Answer";
	/** The calendar the write went to. */
	calendarId: string;
	eventId: string;
}

/** A call to the address that asked to hear of changes. */
export interface ChangeReport {
	channelId: string;
	calendarId: string;
	state: "sync" | "exists";
	/** The status the address answered, once it did. */
	outcome: number | "Sending" | "Lost" | "Unreachable" | "NoRoute";
}

/** What a test can ask of the stand-in, and what Google itself has no call for. */
export interface Controls extends SharedControls<SignInAnswer> {
	addAccount(account: { email: string; id?: string; timeZone?: string }): void;
	addCalendar(account: string, calendar: CalendarEntry): void;
	removeCalendar(account: string, calendarId: string): void;

	/** An access token of this person for their calendar, without the sign-in page. */
	accessToken(account: string): string;

	/** Somebody makes, changes or deletes an event at Google. Nobody gets mail. */
	addEvent(
		place: Place,
		event: EventFields & { id?: string },
		how?: { hidden?: boolean },
	): GoogleEvent;
	changeEvent(place: Place, eventId: string, patch: object): GoogleEvent;
	deleteEvent(place: Place, eventId: string): void;
	/** Every cursor handed out for this calendar answers 410 from now on. */
	expireCursors(place: Place): void;

	/** Google only calls `https` addresses. This sends those of one origin to a local server. */
	routeReports(origin: string, to: string): void;
	loseNextReport(times?: number): void;
	/** The longest that Google lets reports run. */
	limitReports(seconds: number): void;

	messages(): GuestMessage[];
	reports(): ChangeReport[];
}
