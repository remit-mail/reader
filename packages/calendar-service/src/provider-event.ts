import type { RemotePart } from "@remit/mail-oauth-service";
import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { overridesBySlot } from "./expand.js";
import { PROVIDER_EVENT_PROPERTY } from "./feed.js";
import {
	type ParsedCalendar,
	parseCalendar,
	readCalendarComponent,
	serializeCalendar,
} from "./parse.js";
import { keepDateValues, timeProperty } from "./scope.js";
import { resolveTime, tzidOf } from "./time.js";
import { refusing } from "./work.js";

/**
 * On an EXDATE: the provider keeps this date as a cancelled part of its own, and
 * its series doesn't mention it. So the date stays away when a new version of
 * the series comes in.
 */
export const CANCELLED_DATE_PARAMETER = "x-remit-cancelled";

export type EventPart = Pick<RemotePart, "at" | "state" | "icalData">;

export interface MergedEvent {
	/** Null when nothing of the event is left. */
	icalData: string | null;
	/**
	 * A series came, went or moved. Its dates can belong elsewhere now without a
	 * change of their own, and only a read of the whole calendar has them right.
	 */
	needsFullRead: boolean;
}

/** An event the way a provider holds it: the event or series, and its dates. */
interface HeldEvent {
	/** The event or series as it came, until something is done to it. */
	text: string | null;
	calendar: ICAL.Component;
	master: ICAL.Component;
	/** The changed dates, by which date of the series they are. */
	changed: Map<string, ICAL.Component>;
	/** The EXDATE of each cancelled date. */
	cancelled: Map<string, ICAL.Property>;
}

/** Not EXDATE: a date that is left out moves no other. */
const TIMES = ["dtstart", "rrule", "rdate", "exrule"];

/** What decides on which dates a series falls, as text. */
const timesOf = (master: ICAL.Component): string =>
	TIMES.flatMap((name) => master.getAllProperties(name))
		.map((property) => property.toICALString())
		.sort()
		.join("\n");

const isSeries = (master: ICAL.Component): boolean =>
	master.hasProperty("rrule") || master.hasProperty("rdate");

const hasDates = ({ changed, cancelled }: HeldEvent): boolean =>
	changed.size + cancelled.size > 0;

/** Takes the cancelled dates off a series. */
const takeCancelled = (
	{ master }: ParsedCalendar,
	timezone: string,
): Map<string, ICAL.Property> => {
	const cancelled = new Map<string, ICAL.Property>();
	for (const property of master.getAllProperties("exdate")) {
		const time = property.getFirstValue();
		if (!property.getParameter(CANCELLED_DATE_PARAMETER)) continue;
		if (!(time instanceof ICAL.Time)) continue;
		cancelled.set(
			resolveTime(time, tzidOf(property), timezone).isoUtc,
			property,
		);
		master.removeProperty(property);
	}
	return cancelled;
};

const takeApart = async (
	icalData: string,
	timezone: string,
): Promise<CalendarResult<HeldEvent>> => {
	const parsed = await parseCalendar(icalData);
	if (!parsed.ok) return parsed;
	const { component: calendar, master, overrides } = parsed.value;
	const changed = overridesBySlot(parsed.value, timezone);
	const cancelled = takeCancelled(parsed.value, timezone);
	for (const date of overrides) calendar.removeSubcomponent(date);
	const isWhole = changed.size + cancelled.size === 0;
	return {
		ok: true,
		value: {
			text: isWhole ? icalData : null,
			calendar,
			master,
			changed,
			cancelled,
		},
	};
};

const bySlot = <T>(dates: Map<string, T>): T[] =>
	[...dates].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, date]) => date);

/** The dates go in one order, so the same event is the same text each time. */
const putTogether = (event: HeldEvent): string => {
	if (event.text !== null && !hasDates(event)) return event.text;
	for (const exdate of bySlot(event.cancelled))
		event.master.addProperty(exdate);
	for (const date of bySlot(event.changed)) {
		event.calendar.addSubcomponent(date);
	}
	return serializeCalendar(event.calendar);
};

const readPart = async ({
	icalData,
}: EventPart): Promise<
	CalendarResult<Pick<HeldEvent, "calendar" | "master">>
> => {
	const read = await readCalendarComponent(icalData);
	if (!read.ok) return read;
	const master = read.value.getFirstSubcomponent("vevent");
	return master
		? { ok: true, value: { calendar: read.value, master } }
		: calendarFailure("NoEvent", "the part carries no VEVENT");
};

/** Changes one date of a series, or leaves it out. */
const putDate = (
	event: HeldEvent,
	{ at: { recurrenceId: slot }, state }: EventPart,
	date: ICAL.Component,
	timezone: string,
): void => {
	event.text = null;
	event.changed.delete(slot);
	event.cancelled.delete(slot);
	// Also one from the person, who deleted this date in remit.
	const isOther = (instantMs: number) => instantMs !== Date.parse(slot);
	keepDateValues(event.master, "exdate", timezone, isOther);
	if (state === "Present") {
		event.changed.set(slot, date);
		return;
	}
	const property = date.getFirstProperty("recurrence-id");
	const time = property?.getFirstValue();
	if (!(time instanceof ICAL.Time)) return;
	const exdate = timeProperty("exdate", time, tzidOf(property));
	exdate.setParameter(CANCELLED_DATE_PARAMETER, "TRUE");
	event.cancelled.set(slot, exdate);
};

/**
 * The stored event with these parts of it as the provider has them now, in the
 * order they came. A part takes the place of the same part and touches no other.
 * A cancelled date stays left out for as long as its series exists.
 */
export const mergeEventParts = (
	stored: string | null,
	parts: readonly EventPart[],
	timezone: string,
): Promise<CalendarResult<MergedEvent>> =>
	refusing(async () => {
		const held = stored === null ? null : await takeApart(stored, timezone);
		if (held && !held.ok) return held;
		let event = held?.value ?? null;
		let needsFullRead = false;
		for (const part of parts) {
			const isDate = part.at.recurrenceId !== "";
			if (part.state === "Cancelled" && (!isDate || !event)) {
				needsFullRead ||= event !== null && hasDates(event);
				event = null;
				continue;
			}
			const read = await readPart(part);
			if (!read.ok) return read;
			const { calendar, master } = read.value;
			if (isDate) {
				if (!event) {
					return calendarFailure(
						"UnknownOccurrence",
						"a date came without its series",
					);
				}
				putDate(event, part, master, timezone);
				continue;
			}
			const recurs = isSeries(master);
			needsFullRead ||= event
				? (recurs || isSeries(event.master)) &&
					timesOf(event.master) !== timesOf(master)
				: recurs;
			event = {
				text: part.icalData,
				calendar,
				master,
				changed: (recurs && event?.changed) || new Map(),
				cancelled: (recurs && event?.cancelled) || new Map(),
			};
		}
		return {
			ok: true,
			value: { icalData: event && putTogether(event), needsFullRead },
		};
	});

/**
 * One part of an event without its guests: what the first write of a new event
 * says, because the provider can't tell a repeat of that one from a second event.
 */
export const withoutGuests = async (
	icalData: string,
): Promise<CalendarResult<string>> => {
	const read = await readCalendarComponent(icalData);
	if (!read.ok) return read;
	const event = read.value.getFirstSubcomponent("vevent");
	if (!event?.hasProperty("attendee")) return { ok: true, value: icalData };
	event.removeAllProperties("attendee");
	return { ok: true, value: serializeCalendar(read.value) };
};

/** The text with the provider's own fields of another version of the same part. */
export const withProviderFieldsOf = async (
	icalData: string,
	from: string,
): Promise<CalendarResult<string>> => {
	const [to, source] = await Promise.all(
		[icalData, from].map(readCalendarComponent),
	);
	if (!to.ok) return to;
	if (!source.ok) return source;
	const event = to.value.getFirstSubcomponent("vevent");
	const fields = source.value
		.getFirstSubcomponent("vevent")
		?.getFirstPropertyValue(PROVIDER_EVENT_PROPERTY);
	event?.removeAllProperties(PROVIDER_EVENT_PROPERTY);
	if (fields) event?.addPropertyWithValue(PROVIDER_EVENT_PROPERTY, fields);
	return { ok: true, value: serializeCalendar(to.value) };
};

/** The stored event without the changed and cancelled dates that aren't listed. */
export const keepEventDates = (
	stored: string,
	listed: ReadonlySet<string>,
	timezone: string,
): Promise<CalendarResult<string>> =>
	refusing(async () => {
		const held = await takeApart(stored, timezone);
		if (!held.ok) return held;
		for (const dates of [held.value.changed, held.value.cancelled]) {
			for (const slot of dates.keys()) {
				if (!listed.has(slot)) dates.delete(slot);
			}
		}
		return { ok: true, value: putTogether(held.value) };
	});
