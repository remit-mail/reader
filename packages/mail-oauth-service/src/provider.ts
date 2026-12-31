import type { AccountService, CanonicalMailboxRole } from "@remit/domain-enums";

export type AccountServiceName =
	(typeof AccountService)[keyof typeof AccountService];

export type FolderRole =
	(typeof CanonicalMailboxRole)[keyof typeof CanonicalMailboxRole];

/**
 * What a provider package brings: how its sign-in works, and a mail part and a
 * calendar part when it has them. The core knows a provider only by this shape.
 */
export interface AccountProvider {
	/** Stored on the account and used in the route, for example `google`. */
	key: string;
	/** Shown to people, for example `Google`. */
	name: string;
	look: ProviderLook;
	outsideClassificationNeedsConsent: boolean;
	signIn: {
		authorizationUrl(request: SignInRequest): string;
		/** Takes the services, because a provider can give one token per service. */
		redeem(
			code: string,
			services: readonly AccountServiceName[],
		): Promise<SignInGrant>;
		/** Which services the stored `Account.grantedScopes` cover. */
		servicesGranted(grantedScopes: readonly string[]): AccountServiceName[];
		/** Throws `RefreshTokenError`. Only `reauth-required` ends the sign-in. */
		refresh(
			refreshToken: string,
			service: AccountServiceName,
		): Promise<AccessToken>;
		/**
		 * Whether two addresses are one mailbox at this provider. Also takes the
		 * login of an account on its mail server, which can be without a domain.
		 */
		sameMailbox(a: string, b: string): boolean;
	};
	/** Holds for every account on its mail server, also one with an app password. */
	mailServer?: {
		/** Every name its IMAP server goes by. */
		imapHosts: string[];
		/**
		 * Names whose Authentication-Results count. Empty when the server doesn't
		 * remove a forged one.
		 */
		trustedAuthservIds: string[];
		/**
		 * Folders the provider empties by itself, where the spam check may not put
		 * mail. It leaves the mail where it is.
		 */
		spamCheckKeepsOutOf: FolderRole[];
	};
	/** What a sign-in for mail connects to. */
	mail?: {
		imap: ServerAddress;
		smtp: ServerAddress;
		/**
		 * The server files a copy of a sent mail in Sent by itself. Then remit looks
		 * for that copy, and stores none of its own.
		 */
		savesSentCopy: boolean;
		/**
		 * For a server that writes the copy anew: the header with the Message-ID that
		 * remit gave, when the copy has another one. Without it only a copy with the
		 * same content counts.
		 */
		sentCopyIdHeader?: string;
	};
	/**
	 * Speaks iCalendar, so the core never sees the provider's own format. Each call
	 * throws `AccessTokenRefusedError` when the provider doesn't take the token.
	 */
	calendar?: {
		listCalendars(token: string): Promise<RemoteCalendar[]>;
		/**
		 * An empty cursor reads the whole calendar. A date never comes before its
		 * series, so a series that didn't change can come along with it.
		 *
		 * A read with a cursor has only what changed. When a series came, went or
		 * moved, its dates can belong elsewhere without a change of their own, and
		 * only a read of the whole calendar is sure to have those.
		 */
		readChanges(
			token: string,
			calendarId: string,
			cursor: string,
		): AsyncIterable<RemoteChange>;
		/**
		 * Brings one part of an event from what the person started from to what they
		 * left. It takes a moment, so only a job calls it.
		 *
		 * It changes nothing when somebody was there first. Every answer of the
		 * provider is a result, also when it takes nothing more for now. An error means
		 * that the provider did nothing. Only `AnswerLostError` leaves that open, and
		 * then Remit asks once more at once, with `sentBefore`.
		 */
		save(token: string, change: RemoteSave): Promise<RemoteSaveResult>;
		/** What one request for reports covers. */
		reportsCover: "Calendar" | "Account";
		/**
		 * Asks the provider to call an address at every change in a calendar, or in
		 * any of the account when `reportsCover` says so. Then `calendarId` is empty.
		 * It says itself when to ask again. Null when it can't do that for this one.
		 */
		watch(
			token: string,
			calendarId: string,
			request: WatchRequest,
		): Promise<{ askAgainAt: number } | null>;
		/** What a call to that address is. Anybody can make one. */
		readNotification(call: NotificationCall): Notification;
		/** Whether invitations to this mailbox land in this calendar. */
		takesInvitations(calendarId: string, email: string): boolean;
	};
}

/** How a person sees the provider before they sign in. */
export interface ProviderLook {
	/** An SVG, which the app shows as an image. */
	logo: string;
	/** What it brings, for example `Gmail and Google Calendar.` */
	description: string;
	/** What a person meets at the provider, in order. */
	pages: string[];
	/** What a person can do when they signed in, and its IMAP server refused them. */
	mailHelp?: string;
	/** Where a person takes remit off the provider's list. */
	connectedAppsUrl?: string;
}

export interface NotificationCall {
	headers: Headers;
	query: URLSearchParams;
	body: string;
}

export type Notification =
	/** The provider checks who is at the address, and wants this text back. */
	| { kind: "AddressCheck"; answer: string }
	/**
	 * Every report in the call. None at all when it only says that they began.
	 */
	| { kind: "Reports"; reports: CalendarReport[] };

export interface CalendarReport {
	/** The one of the request, or empty for a report that has none. */
	signedText: string;
	/** What the provider calls the request behind it, when that can be renewed. */
	watchId?: string;
	/** Nothing changed: the reports stop soon, unless that request is renewed. */
	isEnding?: boolean;
}

export interface WatchRequest {
	/** The provider refuses a second request with an id that it knows. */
	requestId: string;
	address: string;
	/** Comes back with every call. Whoever has it can start a read. */
	signedText: string;
	/**
	 * The `watchId` of a report. Its signed text was still right, so that request
	 * can go on as it is. When it is gone, the provider gets a new one.
	 */
	renews?: string;
}

export interface SignInRequest {
	/** The signed state, which the provider hands back on the callback. */
	state: string;
	services: readonly AccountServiceName[];
	/** Address to fill in on the provider's page. */
	email?: string;
}

/** What the person gave, which can be less than what was asked. */
export interface SignInGrant {
	/** The provider's own id of the account, for `Account.providerAccountId`. */
	providerAccountId: string;
	email: string;
	/** Absent when the provider sent none. */
	refreshToken?: string;
	/** For `Account.grantedScopes`. */
	grantedScopes: string[];
	/** Where this person's mail goes out, when it isn't at `mail.smtp`. */
	smtp?: ServerAddress;
}

export interface AccessToken {
	accessToken: string;
	/** Epoch seconds */
	expiresAt: number;
	/** Present when the provider replaced the refresh token. The caller stores it. */
	refreshToken?: string;
	/** What this token covers, written as in `Account.grantedScopes`. */
	grantedScopes: string[];
}

export interface ServerAddress {
	host: string;
	port: number;
	tls: boolean;
	startTls: boolean;
}

export interface RemoteCalendar {
	/** The provider's own id, for `CalendarCollection.remoteCalendarId`. */
	calendarId: string;
	/** For `CalendarCollection.remoteAddress`. */
	address: string;
	name: string;
	/** As `#rrggbb`. Empty when the provider has none. */
	color: string;
	/** IANA time zone. Empty when the provider has none. */
	timezone: string;
	readOnly: boolean;
	/** The person has it ticked at the provider, so it starts on. */
	selected: boolean;
}

/**
 * An event at a provider has parts: one for a single event or a whole series,
 * and one for each date that differs from its series. The first has an empty
 * `recurrenceId`. One date of somebody else's series, without that series, is a
 * single event.
 */
export interface PartAddress {
	calendarId: string;
	/** The provider's id of the event. For a date that is the id of its series. */
	eventId: string;
	/**
	 * The date's original start as UTC, the way the calendar store keeps it. For an
	 * all-day series that is midnight in the calendar's zone.
	 */
	recurrenceId: string;
}

export interface RemotePart {
	at: PartAddress;
	state: "Present" | "Cancelled";
	/** Of a cancelled part, count on nothing but its ids and which date it was. */
	icalData: string;
	/** Guards a write: the provider refuses one that names an older version. */
	version: string;
	/** The provider's own copy. The core never looks inside or stores it. */
	original: unknown;
}

/** The provider has this part, and it can't be turned into iCalendar. */
export interface UnreadablePart {
	/** Has an empty `recurrenceId` for a date as well. */
	at: PartAddress;
	state: "Unreadable";
	/** For the log: what is wrong with its times or its rule. */
	reason: string;
}

export type RemoteChange =
	| { kind: "Part"; part: RemotePart | UnreadablePart }
	/** Comes last, and only here is there a new cursor. */
	| { kind: "Done"; cursor: string }
	/** Comes last too, maybe after some parts. The whole calendar has to be read. */
	| { kind: "CursorExpired" };

/** What a person did to one part of an event. */
export interface RemoteSave {
	/**
	 * Without an `eventId` it is the answer to an invitation that Remit has no
	 * event of. The provider looks that up by the UID in the text.
	 */
	at: PartAddress;
	/** What the person started from. Empty for a new event. */
	was: string;
	/** What they left. Empty for a delete. */
	icalData: string;
	/** An earlier try got no answer. Then this one only looks, and sends nothing. */
	sentBefore: boolean;
}

export type RemoteSaveResult =
	/** What the provider has now. Null when it has no such event or date. */
	| { kind: "Saved"; part: RemotePart | null }
	/**
	 * Why the provider keeps its own version, in words a person can read. `part` is
	 * that version when it was read, and null when the provider has none.
	 */
	| { kind: "Refused"; reason: string; part?: RemotePart | null };

/** The provider didn't answer a request that can have done its work. */
export class AnswerLostError extends Error {
	constructor(cause: unknown) {
		super("the provider didn't answer", { cause });
	}
}
