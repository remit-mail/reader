import type {
	CallOutcome,
	SharedControls,
	SignInAnswer as SharedSignInAnswer,
} from "@remit/fake-provider/client";

export type * from "@remit/fake-provider/client";

export interface MicrosoftAccount {
	email: string;
	/** Microsoft's own id of the person, the `oid`. */
	id?: string;
	/** At Outlook.com, and not in an organisation. */
	isPersonal?: boolean;
	/** What the person signs in with, when it isn't their address. */
	userName?: string;
}

/** What the person does on Microsoft's consent page. */
export interface SignInAnswer extends SharedSignInAnswer {
	/**
	 * Permissions that Microsoft doesn't give, although the page is passed. Only a
	 * request for a token shows that.
	 */
	withhold?: string[];
}

export interface EventTime {
	dateTime: string;
	timeZone: string;
}

export type DayOfWeek =
	| "sunday"
	| "monday"
	| "tuesday"
	| "wednesday"
	| "thursday"
	| "friday"
	| "saturday";

export interface Recurrence {
	pattern: {
		type:
			| "daily"
			| "weekly"
			| "absoluteMonthly"
			| "relativeMonthly"
			| "absoluteYearly"
			| "relativeYearly";
		interval: number;
		daysOfWeek?: DayOfWeek[];
		firstDayOfWeek?: DayOfWeek;
		dayOfMonth?: number;
		month?: number;
		index?: "first" | "second" | "third" | "fourth" | "last";
	};
	range: {
		type: "endDate" | "noEnd" | "numbered";
		startDate: string;
		endDate?: string;
		numberOfOccurrences?: number;
		recurrenceTimeZone?: string;
	};
}

export interface Recipient {
	emailAddress: { address: string; name?: string };
}

export interface Attendee extends Recipient {
	type?: "required" | "optional" | "resource";
	status?: { response: string; time?: string };
}

export interface ExtendedProperty {
	id: string;
	value: string;
}

/** What a write can set on an event. */
export interface EventFields {
	subject?: string;
	body?: { contentType: "text" | "html"; content: string };
	location?: { displayName: string };
	showAs?: string;
	sensitivity?: string;
	isAllDay?: boolean;
	start?: EventTime;
	end?: EventTime;
	recurrence?: Recurrence | null;
	attendees?: Attendee[];
	responseRequested?: boolean;
	transactionId?: string;
	singleValueExtendedProperties?: ExtendedProperty[];
}

/** What only somebody at Microsoft decides, and no write of an app. */
export interface EventFacts extends EventFields {
	iCalUId?: string;
	/** Without one the event is the person's own. */
	organizer?: Recipient;
	/** The person's own answer. It can be there without a line in `attendees`. */
	responseStatus?: { response: string };
	isCancelled?: boolean;
	isOnlineMeeting?: boolean;
	onlineMeeting?: { joinUrl: string };
}

export interface MicrosoftEvent extends EventFacts {
	id: string;
	type: "singleInstance" | "occurrence" | "exception" | "seriesMaster";
	changeKey: string;
	createdDateTime: string;
	lastModifiedDateTime: string;
	isOrganizer: boolean;
	originalStartTimeZone: string;
	originalEndTimeZone: string;
	seriesMasterId?: string;
	occurrenceId?: string;
	/** In UTC. */
	originalStart?: string;
	cancelledOccurrences?: string[];
	exceptionOccurrences?: MicrosoftEvent[];
}

export interface CalendarFacts {
	id?: string;
	name: string;
	/** Of somebody else, who shares it. */
	owner?: string;
	canEdit?: boolean;
	hexColor?: string;
}

/** Whose calendar. Without `calendar` it is the main one. */
export interface Place {
	account: string;
	calendar?: string;
}

/** A mail that Microsoft sent to somebody because of a write. */
export interface GuestMessage {
	to: string;
	kind: "Invitation" | "Update" | "Cancellation" | "Answer";
	eventId: string;
}

/** A call to the address that asked to hear of changes. */
export interface ChangeReport {
	subscriptionId: string;
	kind: "AddressCheck" | "Change";
	outcome: CallOutcome;
}

/** What a test can ask of the stand-in, and what Microsoft itself has no call for. */
export interface Controls extends SharedControls<SignInAnswer> {
	addAccount(account: MicrosoftAccount): void;
	/**
	 * The person or their administrator switches IMAP or SMTP off, or on again.
	 * Then a token that is good lets nobody in.
	 */
	switchServer(account: string, server: "imap" | "smtp", isOn: boolean): void;
	/** An administrator can stop Microsoft from storing sent mail in Sent. */
	saveSentCopies(account: string, isOn: boolean): void;

	addCalendar(account: string, calendar: CalendarFacts): void;
	removeCalendar(account: string, calendarId: string): void;
	/** The mailbox gets another address, and stays the same one. */
	moveTo(account: string, address: string): void;
	/** An access token of this person for their calendar, without the sign-in page. */
	accessToken(account: string): string;

	/**
	 * Somebody makes, changes or deletes an event in Outlook. Nobody gets mail. The
	 * id of one date of a series is what `occurrenceOf` gives.
	 */
	addEvent(place: Place, event: EventFacts): MicrosoftEvent;
	changeEvent(place: Place, eventId: string, patch: EventFacts): MicrosoftEvent;
	deleteEvent(place: Place, eventId: string): void;
	/** Everything of one event, as a look in Outlook would show it. */
	event(place: Place, eventId: string): MicrosoftEvent;
	events(place: Place): MicrosoftEvent[];

	/** From now on, whether an event leaves the calendar once the person said no. */
	removeDeclined(isOn: boolean): void;
	/** From now on, whether a whole day starts at midnight in its own zone, and not in UTC. */
	wholeDaysInTheirZone(isOn: boolean): void;

	/** Microsoft only calls `https` addresses. This sends those of one origin to a local server. */
	routeReports(origin: string, to: string): void;
	loseNextReport(times?: number): void;

	messages(): GuestMessage[];
	reports(): ChangeReport[];
}
