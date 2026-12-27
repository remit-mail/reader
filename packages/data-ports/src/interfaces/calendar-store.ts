import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarOccurrenceInput,
	ConnectCalendarInput,
	PutCalendarChangeInput,
	PutCalendarObjectInput,
	UpdateCalendarCollectionInput,
} from "../types.js";
import type { ICalendarChangeRepository } from "./calendar-change.js";
import type { ICalendarCollectionRepository } from "./calendar-collection.js";
import type { ICalendarEventIndexRepository } from "./calendar-event-index.js";
import type { ICalendarFeedTokenRepository } from "./calendar-feed-token.js";
import type { ICalendarObjectRepository } from "./calendar-object.js";
import type {
	ICalendarSuggestionRepository,
	SettleCalendarSuggestionInput,
} from "./calendar-suggestion.js";

/** The repositories a calendar write set reads before it commits. */
export interface CalendarRepositories {
	calendarCollection: ICalendarCollectionRepository;
	calendarObject: ICalendarObjectRepository;
	calendarEventIndex: ICalendarEventIndexRepository;
	calendarSuggestion: ICalendarSuggestionRepository;
	calendarFeedToken: ICalendarFeedTokenRepository;
	calendarChange: ICalendarChangeRepository;
}

/**
 * Writes one resource: bumps the collection's sequence, stores the object at
 * the bumped value and replaces its occurrence rows. The object's id derives
 * from `(calendarId, resourceName)`, so the write needs no read of its own.
 */
export interface PutCalendarObjectWrite {
	kind: "PutObject";
	accountConfigId: string;
	object: Omit<PutCalendarObjectInput, "syncSequence">;
	occurrences: CalendarOccurrenceInput[];
	/**
	 * Fails the whole commit with a `CalendarOvertakenError` when there is a
	 * resource under this name already.
	 */
	isNew?: boolean;
}

/**
 * Rewrites a resource that is already stored, the way a put does, but only
 * while it is still the version that was read: a resource edited or deleted
 * since stays as that edit left it.
 * A collection whose timezone changed re-projects every resource this way.
 */
export interface ReprojectCalendarObjectWrite
	extends Omit<PutCalendarObjectWrite, "kind" | "isNew"> {
	kind: "ReprojectObject";
	/** The etag the resource carried when it was read; a later edit wins. */
	readEtag: string;
}

/** Removes a resource with its occurrence rows, and bumps the sequence. */
export interface DeleteCalendarObjectWrite {
	kind: "DeleteObject";
	accountConfigId: string;
	calendarId: string;
	calendarObjectId: string;
}

/**
 * Settles a suggestion card. Present so accepting a suggestion settles the card
 * in the same commit that writes the resource (issue #1033): a card still
 * asking with the event already in the calendar, or a card marked accepted with
 * no event behind it, is a state nothing later can repair.
 */
export interface SettleCalendarSuggestionWrite {
	kind: "SettleSuggestion";
	accountConfigId: string;
	suggestionId: string;
	settle: SettleCalendarSuggestionInput;
}

export interface UpdateCalendarCollectionWrite {
	kind: "UpdateCollection";
	accountConfigId: string;
	calendarId: string;
	patch: UpdateCalendarCollectionInput;
}

/**
 * Fails the whole commit with a `CalendarOvertakenError` unless the collection
 * is still the enabled subscription that was read. Its id derives from its url segment, so one
 * removed and made again keeps the id and can follow another feed; `createdAt`
 * tells the two apart. Two made in the same millisecond look the same; that is
 * accepted, because it practically can't happen and the next refresh puts it
 * right. It also fails when anything was stored in the collection since:
 * `syncSequence` and `subscriptionFetchedAt` are what it must still carry.
 * Comes first in the list.
 */
export interface RequireSubscriptionWrite {
	kind: "RequireSubscription";
	accountConfigId: string;
	calendarId: string;
	createdAt: number;
	syncSequence: number;
	subscriptionFetchedAt: number;
}

/**
 * Adds a calendar of a provider. One that is there already stays as it is, with
 * its cursor. Fails the whole commit with a `CalendarOvertakenError` when the
 * account was removed or no longer syncs its calendar, so a job that listed the
 * calendars before that brings none of them back.
 */
export interface ConnectCalendarWrite {
	kind: "ConnectCalendar";
	calendar: ConnectCalendarInput;
}

/**
 * Fails the whole commit with a `CalendarOvertakenError` unless the calendar is
 * still the one that was read, with the same time zone and still on or off as it
 * was, and its account is there and syncs its calendar. Every commit to a
 * connected calendar starts with it. Whoever may only write while the calendar
 * is on looks at `subscriptionEnabled` in what it read.
 */
export interface RequireConnectedCalendarWrite {
	kind: "RequireConnectedCalendar";
	/** The calendar as it was read. A job reads it before it asks the provider. */
	calendar: Pick<
		CalendarCollectionItem,
		| "accountConfigId"
		| "calendarId"
		| "createdAt"
		| "timezone"
		| "subscriptionEnabled"
		| "syncCursor"
		| "subscriptionFetchedAt"
	>;
	/**
	 * Given in each commit of what a job read at the provider. The calendar must
	 * then also have the `syncCursor` and the `subscriptionFetchedAt` that were
	 * read, and gets this as its new `subscriptionFetchedAt`. So of two reads at
	 * once, the one that didn't store last writes nothing more, also when neither
	 * is done and the cursor is still the same. It must be later than the one that
	 * was read, and the next commit of the same job expects it.
	 */
	fetchedAt?: number;
	/** Whether the calendar may have no open change, as for taking it away. */
	withoutChanges?: boolean;
	/**
	 * Given when what is written holds for one sign-in only. The account must then
	 * still have this `oauthRefreshTokenHash`.
	 */
	refreshTokenHash?: string;
}

/**
 * Fails the whole commit with a `CalendarOvertakenError` unless the event and
 * its open change are still as they were read; `null` when there was none. It
 * comes before the writes to that event.
 */
export interface RequireEventWrite {
	kind: "RequireEvent";
	accountConfigId: string;
	calendarObjectId: string;
	object: Pick<CalendarObjectItem, "etag"> | null;
	/** Every write of a change moves its `updatedAt`, also within a millisecond. */
	change: Pick<CalendarChangeItem, "changeId" | "updatedAt"> | null;
}

/**
 * Stores the one open change of an event, in the place of an earlier one. Fails
 * the whole commit with a `CalendarOvertakenError` once the Remit account is
 * being removed: the change would go with it, and nobody has seen it.
 */
export interface PutCalendarChangeWrite {
	kind: "PutChange";
	change: PutCalendarChangeInput;
}

/** Takes away the open change of an event, and leaves the event. */
export interface DeleteCalendarChangeWrite {
	kind: "DeleteChange";
	accountConfigId: string;
	calendarObjectId: string;
}

/**
 * Makes the next read of a connected calendar a full one. A read that is under
 * way is then too late, also when it is a full one itself: it may have asked the
 * provider before the reason for this.
 */
export interface EmptySyncCursorWrite {
	kind: "EmptySyncCursor";
	accountConfigId: string;
	calendarId: string;
}

/**
 * Removes a collection with every resource, occurrence, open change and its
 * feed address (issue #1067). A token row outliving its collection is a
 * credential pointing at nothing: it answers 404, but nobody can see it to
 * revoke it, and a later calendar under the same derived id would inherit it.
 */
export interface DeleteCalendarCollectionWrite {
	kind: "DeleteCollection";
	accountConfigId: string;
	calendarId: string;
}

/**
 * Takes the sign-in off an account whose mail uses a password, with its connected
 * calendars, their events and their open changes. Fails the whole commit with a
 * `CalendarOvertakenError` when the account was removed, when its mail uses the
 * sign-in, or when it has an open change that isn't in `changeIds`. Every edit
 * gives a change a new id, so none is lost that the caller hasn't seen.
 */
export interface RemoveSignInWrite {
	kind: "RemoveSignIn";
	accountConfigId: string;
	accountId: string;
	/** The open changes that go with it, as they were read. */
	changeIds: readonly string[];
}

/**
 * Marks a whole Remit account as removed, which starts its removal, and takes the
 * open changes of all its accounts. Somebody who only ever used what needs no row
 * gets one that has the mark from the start: the removal goes by it. Fails the
 * whole commit with a `CalendarOvertakenError` when there is an open change that
 * isn't in `changeIds`.
 */
export interface RemoveAccountConfigWrite {
	kind: "RemoveAccountConfig";
	accountConfigId: string;
	/** The open changes that go with it, as they were read. */
	changeIds: readonly string[];
}

export type CalendarWrite =
	| PutCalendarObjectWrite
	| ReprojectCalendarObjectWrite
	| DeleteCalendarObjectWrite
	| SettleCalendarSuggestionWrite
	| UpdateCalendarCollectionWrite
	| RequireSubscriptionWrite
	| ConnectCalendarWrite
	| RequireConnectedCalendarWrite
	| RequireEventWrite
	| PutCalendarChangeWrite
	| DeleteCalendarChangeWrite
	| EmptySyncCursorWrite
	| DeleteCalendarCollectionWrite
	| RemoveSignInWrite
	| RemoveAccountConfigWrite;

/**
 * The calendar store (issue #15). Reads go through `repos`; a write set is a
 * list of writes that `commit` applies in order: the calendar writes as one
 * atomic batch, then the suggestion settlements, which live with the mail
 * (#1420). A commit that fails between the two is repaired by repeating it,
 * since every write in it converges on a rerun. Writing a
 * resource is three writes — the object, its replaced occurrence rows and the
 * collection's sequence bump — and none of them is meaningful without the
 * others: an object with stale occurrences is a calendar showing events the
 * resource no longer has, and an object written without the bump is a change
 * no sync report will ever hand a client.
 *
 * Nothing inside a commit reads: every decision is made against what `repos`
 * returned before it. A write that a stale read would get wrong is keyed so that
 * repeating or racing it converges (derived ids, upserts), or comes after a
 * `Require…` write that fails the commit when the read went stale.
 */
/** What a commit could not do because a read it was decided on went stale. */
export interface CalendarCommitReport {
	/**
	 * The resources whose `ReprojectObject` wrote nothing, because they were
	 * edited or deleted after they were read.
	 */
	staleReprojections: string[];
}

export interface ICalendarStore {
	readonly repos: CalendarRepositories;
	commit(writes: readonly CalendarWrite[]): Promise<CalendarCommitReport>;
}
