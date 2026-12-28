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
export interface SignInAnswer {
	/** Who signs in. Otherwise `login_hint` decides, or the only account there is. */
	account?: string;
	/** Permissions the person takes the tick off. */
	untick?: string[];
	/** The person presses "Cancel". */
	refuse?: boolean;
	withoutRefreshToken?: boolean;
}

export interface Failure {
	method?: string;
	/** A part of the path, for example `/token` or an event's id. */
	path?: string;
	times?: number;
	/**
	 * `LoseAnswer` does the work and then cuts the line. `LoseRequest` cuts it
	 * before anything happens. Anything else is an answer that does no work.
	 */
	with: "LoseAnswer" | "LoseRequest" | { status: number; reason: string };
}

/** A mail that Google sent to somebody because of a write over the API. */
export interface GuestMessage {
	to: string;
	kind: "Invitation" | "Update" | "Cancellation" | "Answer";
	/** The calendar the write went to. */
	calendarId: string;
	eventId: string;
}

export interface SeenRequest {
	method: string;
	/** With its query. */
	path: string;
	status: number | "LoseAnswer" | "LoseRequest";
}

/** A call to the address that asked to hear of changes. */
export interface ChangeReport {
	channelId: string;
	calendarId: string;
	state: "sync" | "exists";
	/** The status the address answered, once it did. */
	outcome: number | "Sending" | "Lost" | "Unreachable" | "NoRoute";
}

/** A mail that went out over SMTP, as Gmail files its copy in Sent. */
export interface SentMail {
	account: string;
	to: string[];
	/** One character per byte. */
	content: string;
}

export interface MailServers {
	imap: MailServerAddress;
	smtp: MailServerAddress;
}

export interface MailServerAddress {
	host: string;
	port: number;
	tls: boolean;
	startTls: boolean;
}

/**
 * An IMAP server that holds the mailboxes, one per address and all with this
 * password. The stand-in checks the sign-in, and the store does the rest.
 */
export interface MailStore {
	host: string;
	port?: number;
	password: string;
}

/** What a test can ask of the stand-in, and what Google itself has no call for. */
export interface Controls {
	addAccount(account: { email: string; id?: string; timeZone?: string }): void;
	addCalendar(account: string, calendar: CalendarEntry): void;
	removeCalendar(account: string, calendarId: string): void;

	/** Answers the next consent page. Without one the person agrees to everything. */
	nextSignIn(answer: SignInAnswer): void;
	/** An access token of this person for their calendar, without the sign-in page. */
	accessToken(account: string): string;
	/** Google ends every sign-in of this person. */
	endSignIn(account: string): void;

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

	/** Where its IMAP and SMTP server listen. */
	mailServers(): MailServers;
	/** The next connection to this server lets nobody in, whatever the token. */
	refuseNextLogin(server: keyof MailServers): void;
	sentMails(): SentMail[];

	failNext(failure: Failure): void;
	/**
	 * How long Google waits before it looks at a request, from now on. What waits
	 * already goes on at once. So a test can hold Google still with a long time, and
	 * let it go with 0.
	 */
	slowDown(milliseconds: number): void;
	/** Moves Google's clock, so tokens and reports run out. */
	passTime(seconds: number): void;

	/** Google only calls `https` addresses. This sends those of one origin to a local server. */
	routeReports(origin: string, to: string): void;
	loseNextReport(times?: number): void;
	/** The longest that Google lets reports run. */
	limitReports(seconds: number): void;

	messages(): GuestMessage[];
	requests(): SeenRequest[];
	reports(): ChangeReport[];
}
