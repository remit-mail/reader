import { resolveTime, toOffsetIso, toUtcIso } from "@remit/calendar-service";
import type {
	AccountProvider,
	PartAddress,
	RemoteCalendar,
	RemoteChange,
	RemotePart,
	UnreadablePart,
} from "@remit/mail-oauth-service";
import ICAL from "ical.js";
import { GoogleError, googleCaller } from "./call.js";
import type { GoogleEvent } from "./event.js";
import { partOf } from "./part.js";
import { toICalendar } from "./translate.js";

const CALENDARS = ["users", "me", "calendarList"];

const WRITERS = ["owner", "writer", "writerWithoutPrivateAccess"];

const HOUR_MS = 3_600_000;

interface Page {
	nextPageToken?: string;
}

/** An event that Google has. */
type ListedEvent = GoogleEvent & { id: string };

interface EventPage extends Page {
	items: ListedEvent[];
	/** Of the calendar. */
	timeZone: string;
	/** On the last page of a list of changes. */
	nextSyncToken?: string;
}

interface CalendarPage extends Page {
	items: {
		id: string;
		summary?: string;
		/** What the person calls it. */
		summaryOverride?: string;
		backgroundColor?: string;
		timeZone?: string;
		accessRole: string;
		selected?: boolean;
		primary?: boolean;
	}[];
}

/** Which calendar an event was read from. Its zone counts for all-day dates. */
interface ReadFrom {
	calendarId: string;
	timeZone: string;
}

const unlessStatus =
	<T>(status: number, instead: T) =>
	(error: unknown): T => {
		if (error instanceof GoogleError && error.status === status) {
			return instead;
		}
		throw error;
	};

/** All that Google promises of a cancelled event. The rest could stop its removal. */
const CANCELLED_FIELDS = [
	"id",
	"iCalUID",
	"etag",
	"status",
	"recurringEventId",
	"originalStartTime",
	"extendedProperties",
];

const readableFieldsOf = (event: ListedEvent): GoogleEvent =>
	event.status === "cancelled"
		? Object.fromEntries(
				Object.entries(event).filter(([field]) =>
					CANCELLED_FIELDS.includes(field),
				),
			)
		: event;

/**
 * Which date of its series this is. Read from the iCalendar and not from
 * Google's time, because the calendar store does that too: in the hour that a
 * clock shows twice the two can differ.
 */
const recurrenceIdOf = (
	{ originalStartTime }: GoogleEvent,
	{ calendarId, timeZone }: ReadFrom,
): string => {
	const { icalData } = toICalendar({ originalStartTime }, calendarId);
	const property = new ICAL.Component(ICAL.parse(icalData))
		.getFirstSubcomponent("vevent")
		?.getFirstProperty("recurrence-id");
	const time = property?.getFirstValue();
	if (!property || !(time instanceof ICAL.Time)) {
		throw new Error("a date of a series without its original start");
	}
	const zone = property.getParameter("tzid");
	return resolveTime(time, typeof zone === "string" ? zone : "", timeZone)
		.isoUtc;
};

/**
 * One event of Google's as a part. `seriesId` is the series it is a date of. A
 * date without one becomes an event of its own.
 */
const readEvent = async (
	event: ListedEvent,
	from: ReadFrom,
	seriesId?: string,
): Promise<RemotePart | UnreadablePart> => {
	const { calendarId } = from;
	const at = { calendarId, eventId: seriesId ?? event.id, recurrenceId: "" };
	const read = async (): Promise<RemotePart> => {
		const recurrenceId = seriesId ? recurrenceIdOf(event, from) : "";
		const part = partOf(readableFieldsOf(event), { ...at, recurrenceId });
		return { ...part, original: event };
	};
	return read().catch((error) => ({
		at,
		state: "Unreadable",
		reason: String(error),
	}));
};

const eventsOf = (calendarId: string) => ["calendars", calendarId, "events"];

/**
 * What a date of a series can be called at Google, most likely one first.
 *
 * An all-day date goes by its day. Midnight in the calendar's zone falls in UTC
 * on that day or the one before. When a clock goes back it shows an hour twice,
 * and Google's date can be the other one of the two that remit's id can mean.
 */
const originalStartsOf = (
	recurrenceId: string,
	{ start }: GoogleEvent,
): string[] => {
	const instant = Date.parse(recurrenceId);
	if (start?.date !== undefined) {
		return [instant, instant + 24 * HOUR_MS].map((midnight) =>
			toUtcIso(midnight).slice(0, 10),
		);
	}
	const clockAt = (at: number) =>
		toOffsetIso(at, start?.timeZone ?? "UTC").slice(0, 19);
	return [0, -1, 1, -0.5, 0.5]
		.map((hours) => instant + hours * HOUR_MS)
		.filter((at) => clockAt(at) === clockAt(instant))
		.map(toUtcIso);
};

/**
 * The reading half of Google's calendar part. A call that Google refuses throws
 * `GoogleError`.
 */
export const googleCalendarReader = (
	call = googleCaller(),
): Pick<
	NonNullable<AccountProvider["calendar"]>,
	"listCalendars" | "readChanges" | "readPart" | "findInvitation"
> => {
	/** Every page asks with the same parameters, because Google wants that. */
	async function* pages<T extends Page>(
		token: string,
		path: string[],
		query: Record<string, string> = {},
	): AsyncGenerator<T> {
		let page = await call<T>(token, { path, query });
		yield page;
		while (page.nextPageToken) {
			const { nextPageToken: pageToken } = page;
			page = await call<T>(token, { path, query: { ...query, pageToken } });
			yield page;
		}
	}

	const listCalendars = async (token: string): Promise<RemoteCalendar[]> => {
		const calendars: RemoteCalendar[] = [];
		for await (const { items } of pages<CalendarPage>(token, CALENDARS)) {
			for (const entry of items) {
				// Shows when somebody is busy, and no events.
				if (entry.accessRole === "freeBusyReader") continue;
				calendars.push({
					calendarId: entry.id,
					name: entry.summaryOverride ?? entry.summary ?? "",
					color: entry.backgroundColor ?? "",
					timezone: entry.timeZone ?? "",
					readOnly: !WRITERS.includes(entry.accessRole),
					selected: entry.selected ?? false,
				});
			}
		}
		return calendars;
	};

	async function* readChanges(
		token: string,
		calendarId: string,
		cursor: string,
	): AsyncGenerator<RemoteChange> {
		/** Per event that isn't a date, whether it is there or was deleted. */
		const present = new Map<string, boolean>();
		const beforeTheirSeries: { event: ListedEvent; seriesId: string }[] = [];
		const calendar = { calendarId, timeZone: "" };

		const changeOf = async (
			event: ListedEvent,
			seriesId?: string,
		): Promise<RemoteChange> => ({
			kind: "Part",
			part: await readEvent(event, calendar, seriesId),
		});

		let nextCursor: string | undefined;
		let pageToken: string | undefined;
		do {
			// Another parameter here makes every stored cursor useless.
			const page = await call<EventPage>(token, {
				path: eventsOf(calendarId),
				query: {
					...(cursor && { syncToken: cursor }),
					...(pageToken && { pageToken }),
				},
			}).catch(unlessStatus(410, null));
			if (page === null) {
				yield { kind: "CursorExpired" };
				return;
			}
			calendar.timeZone = page.timeZone;
			for (const event of page.items) {
				const seriesId = event.recurringEventId;
				if (seriesId === undefined) {
					present.set(event.id, event.status !== "cancelled");
					yield changeOf(event);
				} else if (present.has(seriesId)) {
					yield changeOf(event, present.get(seriesId) ? seriesId : undefined);
				} else {
					beforeTheirSeries.push({ event, seriesId });
				}
			}
			nextCursor = page.nextSyncToken;
			pageToken = page.nextPageToken;
		} while (pageToken);

		for (const { event, seriesId } of beforeTheirSeries) {
			// The series didn't change, or it is somebody else's and isn't here.
			const hasSeries =
				present.get(seriesId) ??
				(await call<ListedEvent>(token, {
					path: [...eventsOf(calendarId), seriesId],
				}).then(
					({ status }) => status !== "cancelled",
					unlessStatus(404, false),
				));
			present.set(seriesId, hasSeries);
			yield changeOf(event, hasSeries ? seriesId : undefined);
		}

		if (nextCursor === undefined) throw new Error("Google gave no new cursor");
		yield { kind: "Done", cursor: nextCursor };
	}

	const readPart = async (
		token: string,
		{ calendarId, eventId, recurrenceId }: PartAddress,
	): Promise<RemotePart | UnreadablePart | null> => {
		const path = [...eventsOf(calendarId), eventId];
		const event = await call<ListedEvent>(token, { path }).catch(
			unlessStatus(404, null),
		);
		if (event === null) {
			// Google says the same of a calendar that is gone, and then this throws.
			await call(token, {
				path: eventsOf(calendarId),
				query: { maxResults: "1" },
			});
			return null;
		}
		if (recurrenceId === "") {
			return readEvent(event, { calendarId, timeZone: "" });
		}
		for (const originalStart of originalStartsOf(recurrenceId, event)) {
			for await (const { items, timeZone } of pages<EventPage>(
				token,
				[...path, "instances"],
				{ originalStart, showDeleted: "true" },
			)) {
				for (const date of items) {
					const part = await readEvent(date, { calendarId, timeZone }, eventId);
					if (
						part.state === "Unreadable" ||
						part.at.recurrenceId === recurrenceId
					) {
						return part;
					}
				}
			}
		}
		return null;
	};

	const ownCalendarId = async (token: string): Promise<string> => {
		for await (const { items } of pages<CalendarPage>(token, CALENDARS, {
			showHidden: "true",
		})) {
			const own = items.find(({ primary }) => primary);
			if (own) return own.id;
		}
		throw new Error("Google lists no calendar of the person's own");
	};

	const findInvitation = async (
		token: string,
		icalUid: string,
		recurrenceId: string,
	): Promise<RemotePart | UnreadablePart | null> => {
		const calendar = { calendarId: await ownCalendarId(token), timeZone: "" };
		const events: ListedEvent[] = [];
		for await (const page of pages<EventPage>(
			token,
			eventsOf(calendar.calendarId),
			{
				iCalUID: icalUid,
				showHiddenInvitations: "true",
			},
		)) {
			calendar.timeZone = page.timeZone;
			events.push(...page.items);
		}
		const whole = events.find(
			({ recurringEventId }) => recurringEventId === undefined,
		);
		if (recurrenceId === "") return whole ? readEvent(whole, calendar) : null;
		if (whole?.recurrence) {
			const { calendarId } = calendar;
			return readPart(token, { calendarId, eventId: whole.id, recurrenceId });
		}
		for (const event of events) {
			const { at } = await readEvent(event, calendar, event.recurringEventId);
			if (at.recurrenceId === recurrenceId) return readEvent(event, calendar);
		}
		return null;
	};

	return { listCalendars, readChanges, readPart, findInvitation };
};
