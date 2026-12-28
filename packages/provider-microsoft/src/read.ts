import { toUtcIso } from "@remit/calendar-service";
import type {
	PartAddress,
	RemoteCalendar,
	RemoteChange,
	RemotePart,
	UnreadablePart,
} from "@remit/mail-oauth-service";
import type ICAL from "ical.js";
import pMap from "p-map";
import { MicrosoftError, microsoftCaller } from "./call.js";
import { EVENT_FIELDS, type MicrosoftEvent } from "./event.js";
import {
	cancelledDate,
	cancelledDatesOf,
	dateOfSeries,
	slotOf,
	toICalendar,
} from "./translate.js";

/**
 * Remit's id of the main calendar, which stays when Microsoft's id of it doesn't.
 */
export const MAIN_CALENDAR = "main";

const PAGE_SIZE = "100";
/** The most that Microsoft gives on one page. */
const IDS_PER_PAGE = "1000";
/**
 * Microsoft allows four for a mailbox. One stays free for a save, which goes on
 * beside a read:
 * https://learn.microsoft.com/en-us/graph/throttling-limits#outlook-service-limits
 */
const REQUESTS_AT_A_TIME = 3;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Remit's own id of an event that it made. Every other event goes by Microsoft's. */
const OWN_ID = /^[0-9a-f]{32}$/;
const MARK = "remit-";
/** The mark as something to search for. Microsoft wants a GUID of our own here. */
const MARK_PROPERTY =
	"String {6f2f1a0c-9d0b-4c55-8a7c-3c1d5a7e9b42} Name RemitEventId";

/** Goes with a new event, so that Remit knows it again. */
export const markOf = (eventId: string) => ({
	// https://learn.microsoft.com/en-us/graph/api/resources/event
	transactionId: `${MARK}${eventId}`,
	// https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties
	singleValueExtendedProperties: [
		{ id: MARK_PROPERTY, value: `${MARK}${eventId}` },
	],
});

const markedIdOf = ({
	transactionId,
	isOrganizer,
}: MicrosoftEvent): string | null => {
	const id = transactionId?.startsWith(MARK)
		? transactionId.slice(MARK.length)
		: "";
	return isOrganizer && OWN_ID.test(id) ? id : null;
};

const oldestFirst = (
	one: Pick<MicrosoftEvent, "createdDateTime">,
	other: Pick<MicrosoftEvent, "createdDateTime">,
): number =>
	Date.parse(one.createdDateTime) - Date.parse(other.createdDateTime);

interface CalendarEntry {
	id: string;
	name?: string;
	hexColor?: string;
	isDefaultCalendar?: boolean;
	canEdit?: boolean;
	owner?: { address?: string };
}

/** A calendar that Microsoft lets this person open. */
export interface OpenCalendar {
	calendarId: string;
	path: string[];
	/** Whose it is, by now. */
	address: string;
}

/** Where the last whole read stands. */
interface Cursor {
	/** How many events there were, and when the last one changed. */
	seen: string;
	readAt: number;
}

const pathOf = (calendarId: string): string[] =>
	calendarId === MAIN_CALENDAR
		? ["me", "calendar"]
		: ["me", "calendars", calendarId];

const unlessGone = (error: unknown): null => {
	if (error instanceof MicrosoftError && error.status === 404) return null;
	throw error;
};

/** One part, or that it can't be read. */
const readable = (
	at: PartAddress,
	event: MicrosoftEvent,
	{ address }: OpenCalendar,
	series?: MicrosoftEvent,
): Promise<RemotePart | UnreadablePart> => {
	const read = async (): Promise<RemotePart> => ({
		at: {
			...at,
			recurrenceId: series
				? slotOf(dateOfSeries(series, event.originalStart ?? ""))
				: "",
		},
		state: "Present",
		icalData: toICalendar(event, { address, series }),
		version: event.changeKey,
		original: event,
	});
	return read().catch((error) => ({
		at: { ...at, recurrenceId: "" },
		state: "Unreadable",
		reason: String(error),
	}));
};

/** A date that somebody took out of its series. */
export const cancelledPart = (
	at: PartAddress,
	series: MicrosoftEvent,
	recurrenceId: ICAL.Property,
): RemotePart => ({
	at: { ...at, recurrenceId: slotOf(recurrenceId) },
	state: "Cancelled",
	icalData: cancelledDate(series, recurrenceId),
	version: series.changeKey,
	original: null,
});

/** A series with every date that differs from it. */
const partsOfSeries = async (
	at: PartAddress,
	series: MicrosoftEvent,
	calendar: OpenCalendar,
): Promise<(RemotePart | UnreadablePart)[]> => {
	const whole = await readable(at, series, calendar);
	if (whole.state === "Unreadable") return [whole];
	return [
		whole,
		...(await Promise.all(
			(series.exceptionOccurrences ?? []).map((date) =>
				readable(at, date, calendar, series),
			),
		)),
		...cancelledDatesOf(series).map((date) => cancelledPart(at, series, date)),
	];
};

/** One part of an event, with the series that it is a date of. */
export interface FoundPart {
	part: RemotePart | UnreadablePart;
	series?: MicrosoftEvent;
}

/**
 * The reading half of Microsoft's calendar part. A call that Microsoft refuses
 * throws `MicrosoftError`.
 */
export const microsoftCalendarReader = (
	{ call, pages } = microsoftCaller(),
) => {
	const open = async (
		token: string,
		calendarId: string,
	): Promise<OpenCalendar> => {
		const path = pathOf(calendarId);
		const { owner } = await call<CalendarEntry>(token, {
			path,
			query: { $select: "id,owner" },
		});
		return { calendarId, path, address: owner?.address ?? "" };
	};

	const listCalendars = async (token: string): Promise<RemoteCalendar[]> => {
		const calendars: RemoteCalendar[] = [];
		for await (const { value } of pages<CalendarEntry>(token, {
			path: ["me", "calendars"],
			query: {
				$select: "id,name,hexColor,isDefaultCalendar,canEdit,owner",
				$top: PAGE_SIZE,
			},
		})) {
			for (const entry of value) {
				calendars.push({
					calendarId: entry.isDefaultCalendar ? MAIN_CALENDAR : entry.id,
					address: entry.owner?.address ?? "",
					name: entry.name ?? "",
					color: entry.hexColor ?? "",
					timezone: "",
					readOnly: !entry.canEdit,
					selected: true,
				});
			}
		}
		return calendars;
	};

	/** A series comes with its changed and cancelled dates. */
	const byId = (
		token: string,
		{ path }: OpenCalendar,
		id: string,
	): Promise<MicrosoftEvent | null> =>
		call<MicrosoftEvent>(token, {
			path: [...path, "events", id],
			query: {
				$select: [
					...EVENT_FIELDS,
					"cancelledOccurrences",
					"exceptionOccurrences",
				].join(),
				$expand: "exceptionOccurrences",
			},
		}).catch(unlessGone);

	/** Says in one request whether anything in a calendar changed. */
	const lookAt = async (token: string, calendarId: string): Promise<string> => {
		const { value, "@odata.count": count } = await call<{
			value: MicrosoftEvent[];
			"@odata.count"?: number;
		}>(token, {
			path: [...pathOf(calendarId), "events"],
			query: {
				$count: "true",
				$top: "1",
				$orderby: "lastModifiedDateTime desc",
				$select: "id,lastModifiedDateTime",
			},
		});
		return `${count} ${value[0]?.lastModifiedDateTime ?? ""}`;
	};

	async function* readChanges(
		token: string,
		calendarId: string,
		cursor: string,
	): AsyncGenerator<RemoteChange> {
		// Before the pages, so a change during the read shows in the next one.
		const seen = await lookAt(token, calendarId);
		const readAt = Date.now();
		if (cursor !== "") {
			const last: Cursor = JSON.parse(cursor);
			const isSame = last.seen === seen && readAt - last.readAt < HOUR_MS;
			yield isSame ? { kind: "Done", cursor } : { kind: "CursorExpired" };
			return;
		}

		const calendar = await open(token, calendarId);
		const partsOf = async (
			event: MicrosoftEvent,
			eventId: string,
		): Promise<(RemotePart | UnreadablePart)[]> => {
			const at = { calendarId, eventId, recurrenceId: "" };
			if (event.type !== "seriesMaster") {
				return [await readable(at, event, calendar)];
			}
			const series = await byId(token, calendar, event.id);
			return series ? partsOfSeries(at, series, calendar) : [];
		};
		async function* read(events: [MicrosoftEvent, string][]) {
			const found = await pMap(events, (event) => partsOf(...event), {
				concurrency: REQUESTS_AT_A_TIME,
			});
			for (const part of found.flat()) {
				yield { kind: "Part", part } satisfies RemoteChange;
			}
		}

		const path = [...calendar.path, "events"];
		const listed = new Set<string>();
		// By Microsoft's id, because an event can be on two pages.
		const marked = new Map<string, MicrosoftEvent>();
		async function* readUnmarked(events: MicrosoftEvent[]) {
			const others: [MicrosoftEvent, string][] = [];
			for (const event of events) {
				listed.add(event.id);
				if (markedIdOf(event)) marked.set(event.id, event);
				else others.push([event, event.id]);
			}
			yield* read(others);
		}
		let pagesRead = 0;
		for await (const { value } of pages<MicrosoftEvent>(token, {
			path,
			query: { $select: EVENT_FIELDS.join(), $top: PAGE_SIZE },
		})) {
			pagesRead += 1;
			yield* readUnmarked(value);
		}
		// An event that goes away during the read moves the ones after it a place up,
		// so one of them can be on no page. It isn't gone.
		if (pagesRead > 1) {
			for await (const { value } of pages<MicrosoftEvent>(token, {
				path,
				query: { $select: "id", $top: IDS_PER_PAGE },
			})) {
				const missed = value.filter(({ id }) => !listed.has(id));
				const events = await pMap(
					missed,
					({ id }) => byId(token, calendar, id),
					{
						concurrency: REQUESTS_AT_A_TIME,
					},
				);
				yield* readUnmarked(events.filter((event) => event !== null));
			}
		}
		// A copy made in Outlook can have the same mark. The oldest keeps Remit's id.
		const taken = new Set<string>();
		yield* read(
			[...marked.values()].sort(oldestFirst).map((event) => {
				const eventId = markedIdOf(event) ?? event.id;
				if (taken.has(eventId)) return [event, event.id];
				taken.add(eventId);
				return [event, eventId];
			}),
		);
		yield {
			kind: "Done",
			cursor: JSON.stringify({ seen, readAt } satisfies Cursor),
		};
	}

	/** Also finds an event that Remit made, by the mark it gave it. */
	const find = async (
		token: string,
		calendar: OpenCalendar,
		eventId: string,
	): Promise<MicrosoftEvent | null> => {
		if (!OWN_ID.test(eventId)) return byId(token, calendar, eventId);
		const marked: MicrosoftEvent[] = [];
		// Microsoft documents this search for the whole mailbox only.
		for await (const { value } of pages<MicrosoftEvent>(token, {
			path: ["me", "events"],
			query: {
				$filter: `singleValueExtendedProperties/Any(ep: ep/id eq '${MARK_PROPERTY}' and ep/value eq '${MARK}${eventId}')`,
				$select: "id,createdDateTime",
			},
		})) {
			marked.push(...value);
		}
		for (const { id } of marked.sort(oldestFirst)) {
			const event = await byId(token, calendar, id);
			if (event) return event;
		}
		return null;
	};

	/** Null when Microsoft has no such event or date. */
	const readPart = async (
		token: string,
		calendar: OpenCalendar,
		at: PartAddress,
		/** Microsoft's id, when somebody knows it already. */
		id = at.eventId,
	): Promise<FoundPart | null> => {
		const event = await find(token, calendar, id);
		if (event === null) return null;
		if (at.recurrenceId === "") {
			return { part: await readable(at, event, calendar) };
		}
		const parts = await partsOfSeries(at, event, calendar);
		const known = parts.find(
			(part) =>
				part.state === "Unreadable" || part.at.recurrenceId === at.recurrenceId,
		);
		if (known) return { part: known, series: event };
		const slot = Date.parse(at.recurrenceId);
		for await (const { value } of pages<MicrosoftEvent>(token, {
			path: [...calendar.path, "events", event.id, "instances"],
			query: {
				startDateTime: toUtcIso(slot - DAY_MS),
				endDateTime: toUtcIso(slot + DAY_MS),
				$select: EVENT_FIELDS.join(),
			},
		})) {
			for (const date of value) {
				const part = await readable(at, date, calendar, event);
				if (part.at.recurrenceId === at.recurrenceId) {
					return { part, series: event };
				}
			}
		}
		return null;
	};

	/** The event that Outlook made of an invitation. */
	const findInvitation = async (
		token: string,
		calendar: OpenCalendar,
		icalUid: string,
	): Promise<FoundPart | null> => {
		for await (const { value } of pages<MicrosoftEvent>(token, {
			path: [...calendar.path, "events"],
			query: {
				$filter: `iCalUId eq '${icalUid.replaceAll("'", "''")}'`,
				$select: EVENT_FIELDS.join(),
			},
		})) {
			const [event] = value;
			if (event) {
				const { calendarId } = calendar;
				const at = { calendarId, eventId: event.id, recurrenceId: "" };
				return { part: await readable(at, event, calendar) };
			}
		}
		return null;
	};

	return { open, listCalendars, readChanges, readPart, findInvitation };
};

export type MicrosoftReader = ReturnType<typeof microsoftCalendarReader>;
