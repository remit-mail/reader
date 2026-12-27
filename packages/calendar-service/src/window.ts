import type { CalendarParticipation as CalendarParticipationValue } from "@remit/api-openapi-types";
import type {
	CalendarCollectionItem,
	CalendarEventIndexItem,
	CalendarObjectItem,
	CalendarOccurrenceInput,
	ICalendarEventIndexRepository,
	ICalendarObjectRepository,
} from "@remit/data-ports";
import {
	CalendarEventStatus,
	CalendarParticipation,
	CalendarSource,
	CalendarTransparency,
} from "@remit/domain-enums";
import { isConnected, organizedElsewhere, selfIn } from "./connected.js";
import { expandCalendarWindow } from "./expand.js";
import { type ParsedCalendar, parseCalendar } from "./parse.js";
import { participationBySlot } from "./participation.js";
import { toOffsetIso, toUtcIso } from "./time.js";
import { isWaitingInvitation } from "./waiting-invitation.js";
import { CalendarWork, refusing } from "./work.js";

/**
 * How far before the window occurrences are read, so one that started earlier
 * and runs into it is still returned.
 *
 * The occurrence index is keyed by start, which is the only key a range read
 * can use, so an event that began before the window is invisible to it. A
 * bounded lookback buys back the events people actually have — a meeting that
 * started last night, a week away, a fortnight of leave — without turning a
 * day's read into a read of the whole calendar. An all-day block longer than
 * this that began before the window is the one thing it misses.
 */
export const CALENDAR_WINDOW_LOOKBACK_DAYS = 31;

const LOOKBACK_MS = CALENDAR_WINDOW_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

/** One occurrence, in the form a client renders. */
export interface CalendarInstance {
	calendarId: string;
	calendarObjectId: string;
	recurrenceId: string;
	icalUid: string;
	summary: string;
	/** ISO 8601 with the collection's own offset — what a client draws. */
	start: string;
	end: string;
	/** ISO 8601 UTC instant — what sorts and compares. */
	startAt: string;
	endAt: string;
	allDay: boolean;
	status: CalendarObjectItem["status"];
	transparency: CalendarObjectItem["transparency"];
	zoneCertainty: CalendarObjectItem["zoneCertainty"];
	etag: string;
	hasRecurrence: boolean;
	/** Where the reader stands on this occurrence, read from the bytes it came from. */
	participation: CalendarParticipationValue;
	/** Whether another calendar organizes the event, so it can't be edited here. */
	organizedElsewhere: boolean;
}

export interface CalendarWindowRepositories {
	calendarObject: Pick<
		ICalendarObjectRepository,
		"find" | "listIncompleteExpansions" | "listNamesByUid"
	>;
	calendarEventIndex: Pick<ICalendarEventIndexRepository, "listByStartRange">;
}

export interface CalendarWindow {
	/** ISO 8601 UTC instant, inclusive. */
	from: string;
	/** ISO 8601 UTC instant, exclusive. */
	to: string;
}

/**
 * What a read may spend on one series it expands live. It is more than storing
 * one may cost, so ordinary old series still show.
 */
const LIVE_EVENT_WORK = 3_000_000;

/** What a read may spend on every event in its window together. */
const VIEW_WORK = 10_000_000;

/** What drawing one stored occurrence costs. */
const ROW_WORK = 10;

/** A stored resource and what drawing its occurrences takes. */
interface ReadableObject {
	object: CalendarObjectItem;
	parsed: ParsedCalendar;
	participationAt: ReturnType<typeof participationBySlot>;
	organizedElsewhere: boolean;
}

/**
 * Reads a stored resource back, or answers null for one that is refused. What
 * is refused can grow after an event was stored, and such an event is left out
 * rather than taking the others in the window with it.
 */
const readObject = async (
	collection: CalendarCollectionItem,
	object: CalendarObjectItem,
	self: ReadonlySet<string>,
	work: CalendarWork,
	rows = 0,
): Promise<ReadableObject | null> => {
	const read = await refusing(async () => {
		work.spend(rows * ROW_WORK);
		const parsed = await parseCalendar(object.icalData, work);
		if (!parsed.ok) return parsed;
		return {
			ok: true,
			value: {
				object,
				parsed: parsed.value,
				participationAt: participationBySlot(
					parsed.value,
					collection.timezone,
					selfIn(collection, self),
				),
				organizedElsewhere: organizedElsewhere(collection, parsed.value),
			},
		};
	});
	return read.ok ? read.value : null;
};

/** The occurrences of a series the index stops short of, null when it is refused. */
const expandLive = async (
	collection: CalendarCollectionItem,
	{ parsed }: ReadableObject,
	window: { fromMs: number; toMs: number },
): Promise<CalendarOccurrenceInput[] | null> => {
	const expanded = await refusing(async () => ({
		ok: true,
		value: expandCalendarWindow(parsed, collection.timezone, window),
	}));
	return expanded.ok ? expanded.value : null;
};

const instanceOf = (
	collection: CalendarCollectionItem,
	{ object, participationAt, organizedElsewhere }: ReadableObject,
	occurrence: CalendarOccurrenceInput,
): CalendarInstance => ({
	calendarId: collection.calendarId,
	calendarObjectId: object.calendarObjectId,
	recurrenceId: occurrence.recurrenceId,
	icalUid: object.icalUid,
	summary: occurrence.summary,
	start: toOffsetIso(Date.parse(occurrence.startAt), collection.timezone),
	end: toOffsetIso(Date.parse(occurrence.endAt), collection.timezone),
	startAt: occurrence.startAt,
	endAt: occurrence.endAt,
	allDay: occurrence.allDay,
	status: occurrence.status,
	transparency: occurrence.transparency,
	zoneCertainty: object.zoneCertainty,
	etag: object.etag,
	hasRecurrence: object.hasRecurrence,
	participation: participationAt(occurrence.recurrenceId),
	organizedElsewhere,
});

/** A stored occurrence of an event that a window leaves out. */
type LeftOut = CalendarEventIndexItem & Pick<CalendarInstance, "icalUid">;

/** What a window holds, and the stored rows of the events it leaves out. */
interface WindowRead {
	instances: CalendarInstance[];
	leftOut: LeftOut[];
}

/**
 * Leaves out the events that a connected calendar among these holds too, by
 * their UID, so each is drawn once. The provider has the latest of such an event.
 * An invitation that stands in for its event gives way to that event as well.
 * A series stays when the provider has only some of its dates.
 */
const drawnOnce = async (
	repository: CalendarWindowRepositories["calendarObject"],
	collections: CalendarCollectionItem[],
	{ calendarId }: CalendarCollectionItem,
	objects: CalendarObjectItem[],
): Promise<CalendarObjectItem[]> => {
	const connected = collections
		.filter((one) => isConnected(one) && one.subscriptionEnabled)
		.map((one) => one.calendarId);
	const inConnected = connected.includes(calendarId);
	const asked = inConnected
		? objects.filter(({ resourceName }) => isWaitingInvitation(resourceName))
		: objects;
	if (connected.length === 0 || asked.length === 0) return objects;
	const held = await repository.listNamesByUid(
		connected,
		asked.map(({ icalUid }) => icalUid),
	);
	const isElsewhere = ({ icalUid, hasRecurrence }: CalendarObjectItem) =>
		held.some(
			(one) =>
				one.icalUid === icalUid &&
				(one.hasRecurrence || !hasRecurrence) &&
				!(inConnected && isWaitingInvitation(one.resourceName)),
		);
	return objects.filter(
		(object) => !asked.includes(object) || !isElsewhere(object),
	);
};

const readWindow = async (
	repositories: CalendarWindowRepositories,
	collections: CalendarCollectionItem[],
	window: CalendarWindow,
	self: ReadonlySet<string>,
): Promise<WindowRead> => {
	const fromMs = Date.parse(window.from);
	const toMs = Date.parse(window.to);
	const lookbackFrom = toUtcIso(fromMs - LOOKBACK_MS);

	const instances: CalendarInstance[] = [];
	const leftOut: LeftOut[] = [];
	const work = new CalendarWork(VIEW_WORK);
	// The reader's own calendars come first, so a feed never spends their share.
	const ownFirst = [
		...collections.filter(({ source }) => source !== CalendarSource.Subscribed),
		...collections.filter(({ source }) => source === CalendarSource.Subscribed),
	];
	for (const collection of ownFirst) {
		// Both reads are bounded by the window: the occurrence rows that start in
		// it, and the handful of series whose index stops short of it. Neither
		// grows with the size of the calendar.
		const live = await repositories.calendarObject.listIncompleteExpansions(
			collection.calendarId,
			window.to,
		);
		const rows = await repositories.calendarEventIndex.listByStartRange(
			collection.calendarId,
			lookbackFrom,
			window.to,
		);
		const rowsOf = new Map<string, CalendarEventIndexItem[]>();
		for (const row of rows) {
			const own = rowsOf.get(row.calendarObjectId);
			if (own) own.push(row);
			else rowsOf.set(row.calendarObjectId, [row]);
		}
		const liveIds = new Set(live.map((object) => object.calendarObjectId));

		// One read and one parse per resource that actually appears in the window,
		// for all of its own occurrences. The parse is what the reader's own
		// answer is read from.
		const listed: CalendarObjectItem[] = [];
		for (const calendarObjectId of rowsOf.keys()) {
			if (liveIds.has(calendarObjectId)) continue;
			const object = await repositories.calendarObject.find(
				collection.calendarId,
				calendarObjectId,
			);
			if (object) listed.push(object);
		}
		const drawn = await drawnOnce(
			repositories.calendarObject,
			collections,
			collection,
			[...listed, ...live],
		);
		const byId = new Map<
			string,
			{ icalUid: string; read: ReadableObject | null }
		>();
		for (const object of drawn) {
			const { calendarObjectId, icalUid } = object;
			if (liveIds.has(calendarObjectId)) continue;
			const eventWork = new CalendarWork(undefined, work);
			const own = rowsOf.get(calendarObjectId) ?? [];
			byId.set(calendarObjectId, {
				icalUid,
				read: await readObject(collection, object, self, eventWork, own.length),
			});
		}
		for (const row of rows) {
			const listed = byId.get(row.calendarObjectId);
			if (!listed) continue;
			const { icalUid, read } = listed;
			if (read) instances.push(instanceOf(collection, read, row));
			else leftOut.push({ ...row, icalUid });
		}

		for (const object of drawn) {
			if (!liveIds.has(object.calendarObjectId)) continue;
			const read = await readObject(
				collection,
				object,
				self,
				new CalendarWork(LIVE_EVENT_WORK, work),
			);
			const occurrences =
				read &&
				(await expandLive(collection, read, {
					fromMs: fromMs - LOOKBACK_MS,
					toMs,
				}));
			if (!occurrences) {
				for (const row of rowsOf.get(object.calendarObjectId) ?? []) {
					leftOut.push({ ...row, icalUid: object.icalUid });
				}
				continue;
			}
			for (const occurrence of occurrences) {
				instances.push(instanceOf(collection, read, occurrence));
			}
		}
	}

	return {
		instances: instances
			.filter((instance) => overlapsWindow(instance, fromMs, toMs))
			.sort((left, right) => left.startAt.localeCompare(right.startAt)),
		leftOut: leftOut.filter((row) => overlapsWindow(row, fromMs, toMs)),
	};
};

/**
 * Every occurrence in a window, across the collections given.
 *
 * Served from the stored occurrence index, except for the series the index
 * does not reach: those are expanded live for this window and nothing is
 * written to serve the read. A series is served from one source or the other,
 * never merged from both, so an occurrence cannot appear twice.
 */
export const listCalendarInstances = async (
	repositories: CalendarWindowRepositories,
	collections: CalendarCollectionItem[],
	window: CalendarWindow,
	self: ReadonlySet<string>,
): Promise<CalendarInstance[]> =>
	(await readWindow(repositories, collections, window, self)).instances;

/**
 * The occurrences of one resource in a window, read from that resource alone:
 * its own index rows where the index reaches the window, and a live expansion
 * of it where it does not.
 */
export const listObjectInstances = async (
	repositories: {
		calendarEventIndex: Pick<ICalendarEventIndexRepository, "listForObject">;
	},
	collection: CalendarCollectionItem,
	object: CalendarObjectItem,
	window: CalendarWindow,
	self: ReadonlySet<string>,
): Promise<CalendarInstance[]> => {
	const fromMs = Date.parse(window.from);
	const toMs = Date.parse(window.to);
	const read = await readObject(
		collection,
		object,
		self,
		new CalendarWork(LIVE_EVENT_WORK),
	);
	if (!read) return [];
	const indexReaches =
		object.expandedThrough === "" || object.expandedThrough >= window.to;

	const occurrences = indexReaches
		? await repositories.calendarEventIndex.listForObject(
				collection.calendarId,
				object.calendarObjectId,
			)
		: await expandLive(collection, read, {
				fromMs: fromMs - LOOKBACK_MS,
				toMs,
			});

	return (occurrences ?? [])
		.map((occurrence) => instanceOf(collection, read, occurrence))
		.filter((instance) => overlapsWindow(instance, fromMs, toMs))
		.sort((left, right) => left.startAt.localeCompare(right.startAt));
};

const overlapsWindow = (
	instance: Pick<CalendarInstance, "startAt" | "endAt">,
	fromMs: number,
	toMs: number,
): boolean => {
	const startMs = Date.parse(instance.startAt);
	if (startMs >= toMs) return false;
	if (startMs >= fromMs) return true;
	return Date.parse(instance.endAt) > fromMs;
};

/** A stretch of time somebody is busy in, as instants. */
export interface BusySpan {
	startMs: number;
	endMs: number;
}

/** The time one occurrence takes, with the UID of its event. */
export interface BusyEvent extends BusySpan {
	icalUid: string;
}

const takesTime = (
	occurrence: Pick<CalendarInstance, "transparency" | "status">,
): boolean =>
	occurrence.transparency === CalendarTransparency.Opaque &&
	occurrence.status !== CalendarEventStatus.Cancelled;

/**
 * Whether an occurrence consumes free/busy time. A cancelled event is not
 * something to work around, one the reader declined is not one they attend,
 * and one marked TRANSP:TRANSPARENT was written precisely to say so.
 */
export const isBusy = (instance: CalendarInstance): boolean =>
	takesTime(instance) &&
	instance.participation !== CalendarParticipation.Declined;

/**
 * Collapses overlapping and touching spans into the stretches they cover.
 *
 * Touching counts: two meetings back to back are one stretch of being busy, and
 * reporting them separately invites a caller to offer the zero-length gap
 * between them as free.
 */
export const mergeBusySpans = (spans: readonly BusySpan[]): BusySpan[] => {
	const sorted = [...spans].sort((left, right) => left.startMs - right.startMs);
	const merged: BusySpan[] = [];
	for (const { startMs, endMs } of sorted) {
		if (endMs <= startMs) continue;
		const last = merged[merged.length - 1];
		if (last && startMs <= last.endMs) {
			last.endMs = Math.max(last.endMs, endMs);
			continue;
		}
		merged.push({ startMs, endMs });
	}
	return merged;
};

/**
 * The time each event in a window takes, across every collection given, and
 * clipped to the window so none claims time outside what was asked for. An
 * event the window leaves out still takes the time its stored rows say:
 * offering that time as free is worse than holding on to it.
 */
export const listBusyEvents = async (
	repositories: CalendarWindowRepositories,
	collections: CalendarCollectionItem[],
	window: CalendarWindow,
	self: ReadonlySet<string>,
): Promise<BusyEvent[]> => {
	const fromMs = Date.parse(window.from);
	const toMs = Date.parse(window.to);
	const { instances, leftOut } = await readWindow(
		repositories,
		collections,
		window,
		self,
	);
	return [...instances.filter(isBusy), ...leftOut.filter(takesTime)]
		.map(({ icalUid, startAt, endAt }) => ({
			icalUid,
			startMs: Math.max(Date.parse(startAt), fromMs),
			endMs: Math.min(Date.parse(endAt), toMs),
		}))
		.filter(({ startMs, endMs }) => endMs > startMs);
};
