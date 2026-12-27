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
		/** Null when the provider has no such part. */
		readPart(
			token: string,
			at: PartAddress,
		): Promise<RemotePart | UnreadablePart | null>;
		/**
		 * Looks in the person's own calendar. Also finds an invitation the provider
		 * hides until it is answered.
		 */
		findInvitation(
			token: string,
			icalUid: string,
			recurrenceId: string,
		): Promise<RemotePart | UnreadablePart | null>;
		/** The `writtenBy` that a part had when the calendar store kept this text of it. */
		writtenByOf(icalData: string): RemotePart["writtenBy"];
		/** No answer is not a result: the call throws, and the job reads before it does anything else. */
		write(token: string, write: RemoteWrite): Promise<RemoteWriteResult>;
		/**
		 * Asks the provider to call an address at every change in a calendar. Null
		 * when it can't do that for this one.
		 */
		watch(
			token: string,
			calendarId: string,
			request: WatchRequest,
		): Promise<{ until: number } | null>;
		/**
		 * The `signedText` that came with such a call, empty when it has none. Null
		 * when the call reports no change.
		 */
		readNotification(headers: Headers): string | null;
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
	/** Where a person takes remit off the provider's list. */
	connectedAppsUrl?: string;
}

export interface WatchRequest {
	/** The provider refuses a second request with an id that it knows. */
	requestId: string;
	address: string;
	/** Comes back with every call. Whoever has it can start a read. */
	signedText: string;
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
	/** When it last changed, by the provider's clock. Left out when that isn't known. */
	changedAt?: number;
	/**
	 * The id of the last write of each `writer` that landed on this part. On a
	 * shared calendar several people can use remit.
	 */
	writtenBy: Readonly<Record<string, string>>;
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

/** Goes on the event, beside those of other writers. */
export interface WriteSignature {
	writer: string;
	writeId: string;
}

export type RemoteWrite = WriteSignature &
	/**
	 * Leaves the guests out: they follow in a `Save`, which has a version. The
	 * `eventId` has the same form for every provider: 32 hex digits. When a
	 * deleted event still holds it, that is `deleted`, and the new event takes its
	 * place. `Gone` then means that the provider can't do that.
	 */
	(
		| {
				kind: "Create";
				at: PartAddress;
				icalData: string;
				deleted: RemotePart | null;
		  }
		| {
				kind: "Save";
				read: RemotePart;
				icalData: string;
				changed: EventField[];
		  }
		/** Leaves its id on the event too, so a delete that somebody undid still shows. */
		| { kind: "Delete"; read: RemotePart }
	);

export type RemoteWriteResult =
	| { kind: "Written"; part: RemotePart }
	| { kind: "AlreadyThere" }
	| { kind: "Stale" }
	/** The part isn't there any more. A delete that lands gives this too. */
	| { kind: "Gone" }
	| { kind: "Refused"; reason: string };
