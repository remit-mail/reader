import type { AccountService, CanonicalMailboxRole } from "@remit/domain-enums";

export type AccountServiceName =
	(typeof AccountService)[keyof typeof AccountService];

/**
 * What a provider package brings: how its sign-in works, and a mail part and a
 * calendar part when it has them. The core knows a provider only by this shape.
 */
export interface AccountProvider {
	/** Stored on the account and used in the route, for example `google`. */
	key: string;
	/** Shown to people, for example `Google`. */
	name: string;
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
		/** Whether two addresses are one mailbox at this provider. */
		sameMailbox(a: string, b: string): boolean;
	};
	mail?: {
		imap: ServerAddress;
		smtp: ServerAddress;
		/** Every name its IMAP server goes by. */
		imapHosts: string[];
		/** The server files a copy of a sent mail in Sent by itself. */
		savesSentCopy: boolean;
		/** Folders the provider empties by itself. */
		emptiedByServer: (typeof CanonicalMailboxRole)[keyof typeof CanonicalMailboxRole][];
	};
	/** Speaks iCalendar, so the core never sees the provider's own format. */
	calendar?: {
		listCalendars(token: string): Promise<RemoteCalendar[]>;
		/** An empty cursor reads the whole calendar. */
		readChanges(
			token: string,
			calendarId: string,
			cursor: string,
		): AsyncIterable<RemoteChange>;
		readPart(token: string, at: PartAddress): Promise<RemotePart | null>;
		/** Also finds an invitation the provider hides until it is answered. */
		findInvitation(
			token: string,
			icalUid: string,
			recurrenceId: string,
		): Promise<RemotePart | null>;
		/** No answer is not a result: the call throws, and the job reads before it does anything else. */
		write(token: string, write: RemoteWrite): Promise<RemoteWriteResult>;
		newEventId(): string;
	};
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
	/** The provider's own id of the account, for `Account.providerAccountId`. Empty when it gives none. */
	providerAccountId: string;
	email: string;
	/** Absent when the provider sent none. */
	refreshToken?: string;
	/** For `Account.grantedScopes`. */
	grantedScopes: string[];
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
 * `recurrenceId`.
 */
export interface PartAddress {
	calendarId: string;
	eventId: string;
	recurrenceId: string;
}

export interface RemotePart {
	at: PartAddress;
	state: "Present" | "Cancelled";
	icalData: string;
	/** Guards a write: the provider refuses one that names an older version. */
	version: string;
	/** The id of remit's last write that landed on this part. Empty when none did. */
	writtenBy: string;
	/** The provider's own copy. The core never looks inside or stores it. */
	original: unknown;
}

export type RemoteChange =
	| { kind: "Part"; part: RemotePart }
	/** Comes last, and only here is there a new cursor. */
	| { kind: "Done"; cursor: string }
	| { kind: "CursorExpired" };

/** A field a person changed. Each guest counts as one of its own. */
export type EventField =
	| {
			kind:
				| "Summary"
				| "Description"
				| "Location"
				| "Start"
				| "End"
				| "RecurrenceRule"
				| "Status"
				| "Transparency";
	  }
	| { kind: "Guest"; email: string };

export type RemoteWrite =
	/** Leaves the guests out: they follow in a `Save`, which has a version. */
	| { kind: "Create"; writeId: string; at: PartAddress; icalData: string }
	| {
			kind: "Save";
			writeId: string;
			read: RemotePart;
			icalData: string;
			changed: EventField[];
	  }
	| { kind: "Delete"; read: RemotePart };

export type RemoteWriteResult =
	| { kind: "Written"; part: RemotePart }
	| { kind: "AlreadyThere" }
	| { kind: "Stale" }
	| { kind: "Gone" }
	| { kind: "Refused"; reason: string };
