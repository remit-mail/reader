import type { CalendarOccurrenceInput } from "@remit/data-ports";
import ICAL from "ical.js";
import type { ParsedCalendar } from "./parse.js";
import {
	type CalendarEventDisplay,
	hasRecurrence,
	projectEventDisplay,
} from "./project.js";
import {
	dtEndTzid,
	dtStartTzid,
	durationOf,
	onSeriesClock,
	resolveTime,
	type SeriesClock,
	toUtcIso,
	tzidOf,
} from "./time.js";
import { nextDate } from "./work.js";

/**
 * How far past a series' own start its occurrences are written out.
 *
 * A recurring event may have no end at all, so something has to bound the
 * write. Two years covers every view a client asks for today and keeps the
 * index one bounded write rather than an unbounded one; a resource whose series
 * runs past it is marked with `expandedThrough` and stays the business of the
 * live expansion that reads it.
 */
export const CALENDAR_EXPANSION_HORIZON_DAYS = 730;

/**
 * Ceiling on occurrences written for one resource, independent of the horizon.
 * A per-minute RRULE fits three quarters of a million instances inside two
 * years; the ceiling turns that into a marked, truncated index instead of a
 * write that takes the process down.
 */
export const CALENDAR_EXPANSION_MAX_OCCURRENCES = 1000;

/**
 * Ceiling on iterator steps a live window expansion may take.
 *
 * A window expansion walks the series from its own start, because a rule is
 * only meaningful from where it was anchored. A daily event written in 2005 is
 * a few thousand steps away from today, which is cheap; a per-minute one is
 * millions, which is a read that never returns. The cap turns the second case
 * into a short answer rather than a hung request.
 */
export const CALENDAR_WINDOW_MAX_STEPS = 50_000;

const HORIZON_MS = CALENDAR_EXPANSION_HORIZON_DAYS * 24 * 60 * 60 * 1000;

export interface CalendarExpansion {
	occurrences: CalendarOccurrenceInput[];
	/**
	 * The instant through which `occurrences` is complete, or `""` when it holds
	 * the whole series.
	 */
	expandedThrough: string;
}

/** What every occurrence of one VEVENT shares, read from it once. */
interface OccurrenceSource {
	component: ICAL.Component;
	display: CalendarEventDisplay;
	startTzid: string;
	endTzid: string;
}

const sourceOf = (component: ICAL.Component): OccurrenceSource => ({
	component,
	display: projectEventDisplay(component),
	startTzid: dtStartTzid(component),
	endTzid: dtEndTzid(component),
});

const occurrenceOf = (
	collectionTimezone: string,
	recurrenceId: string,
	source: OccurrenceSource,
	startDate: ICAL.Time,
	endDate: ICAL.Time,
): CalendarOccurrenceInput => {
	const start = resolveTime(startDate, source.startTzid, collectionTimezone);
	const end = resolveTime(endDate, source.endTzid, collectionTimezone);
	return {
		recurrenceId,
		startAt: start.isoUtc,
		endAt: end.isoUtc,
		allDay: start.isDate,
		...source.display,
	};
};

/**
 * The slot each override claims, canonicalized the way the iterator's slots
 * are, so the two can be compared at all.
 */
export const overridesBySlot = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): Map<string, ICAL.Component> => {
	calendar.work.spend(10 * calendar.overrides.length);
	const bySlot = new Map<string, ICAL.Component>();
	for (const override of calendar.overrides) {
		const recurrenceId = override.getFirstPropertyValue("recurrence-id");
		if (!(recurrenceId instanceof ICAL.Time)) continue;
		const slot = resolveTime(
			recurrenceId,
			tzidOf(override.getFirstProperty("recurrence-id")),
			collectionTimezone,
		).isoUtc;
		bySlot.set(slot, override);
	}
	return bySlot;
};

const civilDate = (time: ICAL.Time): string => time.toString().slice(0, 10);

/**
 * Whether a date was taken out of a series. An EXDATE without a time takes out
 * its whole day, and midnight stands for the day in an all-day series.
 */
const removedFrom = (
	master: ICAL.Component,
	series: SeriesClock,
	collectionTimezone: string,
): ((date: Pick<SeriesDate, "time" | "isoUtc">) => boolean) => {
	// The parser doesn't read the EXDATEs of an event that has nothing to repeat.
	if (!master.hasProperty("rrule") && !master.hasProperty("rdate")) {
		return () => false;
	}
	const instants = new Set<string>();
	const days = new Set<string>();
	for (const property of master.getAllProperties("exdate")) {
		const tzid = tzidOf(property) || series.tzid;
		for (const value of property.getValues()) {
			if (!(value instanceof ICAL.Time)) continue;
			if (
				value.isDate ||
				(series.start.isDate && value.toString().includes("T00:00:00"))
			) {
				days.add(civilDate(value));
			}
			if (value.isDate) continue;
			instants.add(resolveTime(value, tzid, collectionTimezone).isoUtc);
		}
	}
	return ({ time, isoUtc }) =>
		instants.has(isoUtc) || days.has(civilDate(time));
};

/** One date of a series, on the clock of the series. */
export interface SeriesDate {
	time: ICAL.Time;
	instantMs: number;
	isoUtc: string;
	/** Which RRULE gives it, `-1` when only an RDATE does. */
	rule: number;
	/** Whether an EXDATE takes it out. */
	removed: boolean;
}

/** How far one RRULE of a series has come. */
export interface RuleProgress {
	/**
	 * How many dates it gave so far. COUNT counts a date that was taken out too,
	 * and doesn't count one that an RDATE adds.
	 */
	datesBefore: number;
	/** The last of those. */
	dateBefore: SeriesDate | null;
	/** The first date it gives from here on, `null` when it has ended. */
	dateFrom: SeriesDate | null;
}

/** One date with how far every rule has come there. */
interface ListedDate extends SeriesDate {
	rules: RuleProgress[];
}

/**
 * Every date of a series once and in order, those taken out marked as such.
 *
 * ical.js can list them too, but gives a date twice when an RDATE repeats the
 * rule, leaves the start out of a series without a rule, and compares clocks as
 * written when the resource doesn't define their zones.
 */
export function* datesOf(
	{ master, work }: ParsedCalendar,
	collectionTimezone: string,
): Generator<ListedDate, undefined> {
	const { startDate: start } = new ICAL.Event(master);
	const series = { start, tzid: dtStartTzid(master) };
	const isRemoved = removedFrom(master, series, collectionTimezone);
	const dateAt = (time: ICAL.Time, rule: number): SeriesDate => {
		const { instantMs, isoUtc } = resolveTime(
			time,
			series.tzid,
			collectionTimezone,
		);
		const date = { time, instantMs, isoUtc, rule };
		return { ...date, removed: isRemoved(date) };
	};

	const sources = master.getAllProperties("rrule").flatMap((property) => {
		const rule = property.getFirstValue();
		return rule instanceof ICAL.Recur ? [rule.iterator(start)] : [];
	});
	const nextOf = (rule: number): SeriesDate | null => {
		const source = sources[rule];
		const time = source ? nextDate(source) : null;
		return time && dateAt(time.clone(), rule);
	};
	const added = master
		.getAllProperties("rdate")
		.flatMap((property) => {
			const tzid = tzidOf(property) || series.tzid;
			const values = property.getValues();
			work.spend(20 * values.length);
			return values
				.filter((value: unknown) => value instanceof ICAL.Time)
				.map((value: ICAL.Time) =>
					dateAt(onSeriesClock(value, tzid, series, collectionTimezone), -1),
				);
		})
		.sort((left, right) => left.instantMs - right.instantMs)
		.values();

	const firsts =
		sources.length === 0
			? [dateAt(start.clone(), 0)]
			: sources.map((_source, rule) => nextOf(rule));
	let rules = firsts.map(
		(dateFrom): RuleProgress => ({
			datesBefore: 0,
			dateBefore: null,
			dateFrom,
		}),
	);
	let extra = added.next().value;
	// A rule gives the same moment twice when the clock skips an hour.
	const given = new Set<number>();
	while (true) {
		const [first] = [...rules.map(({ dateFrom }) => dateFrom), extra]
			.filter((date) => date != null)
			.sort((left, right) => left.instantMs - right.instantMs);
		if (!first) return;
		if (!given.has(first.instantMs)) yield { ...first, rules };
		given.add(first.instantMs);
		rules = rules.map((progress, rule) =>
			progress.dateFrom?.instantMs === first.instantMs
				? {
						datesBefore: progress.datesBefore + 1,
						dateBefore: progress.dateFrom,
						dateFrom: nextOf(rule),
					}
				: progress,
		);
		while (extra?.instantMs === first.instantMs) extra = added.next().value;
	}
}

/**
 * When one date of a series starts and ends. A changed date says so itself:
 * ical.js looks it up by the text of its slot, and misses one in another zone.
 */
export const occurrenceTimes = (
	event: ICAL.Event,
	slot: ICAL.Time,
	override: ICAL.Component | undefined,
	duration: ICAL.Duration,
): { startDate: ICAL.Time; endDate: ICAL.Time } => {
	if (override) return new ICAL.Event(override);
	const details = event.getOccurrenceDetails(slot);
	// Another item is a change to this date and all after it.
	if (details.item !== event) return details;
	const endDate = slot.clone();
	endDate.addDuration(duration);
	return { startDate: slot, endDate };
};

/** The window a walk collects occurrences in, and what bounds the walk. */
interface WalkBounds {
	/** Occurrences starting before this are stepped past, not collected. */
	fromMs: number;
	/** The walk stops once a slot starts after this. */
	throughMs: number;
	maxOccurrences: number;
	maxSteps: number;
}

interface Walk {
	occurrences: CalendarOccurrenceInput[];
	/** Whether the walk stopped on a bound rather than on the series ending. */
	truncated: boolean;
	/** Start of the last slot the walk collected, or `""` when it collected none. */
	lastIteratedStart: string;
}

/**
 * Walks a recurring resource's occurrences between the bounds it is given.
 *
 * The walk follows the master's own RRULE and RDATE slots, so it never reaches an
 * override whose RECURRENCE-ID names another slot — the shape a client writes
 * after moving one instance and then editing the rule. Those are walked
 * explicitly, so every VEVENT in the resource is an occurrence somebody can find.
 */
const walkOccurrences = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	bounds: WalkBounds,
): Walk => {
	const event = new ICAL.Event(calendar.master);
	for (const override of calendar.overrides) {
		event.relateException(override);
	}

	const overrideBySlot = new Map(
		[...overridesBySlot(calendar, collectionTimezone)].map(
			([slot, override]) => [slot, sourceOf(override)],
		),
	);
	// The rule's start and an end derived from the master's duration are both in
	// the master's start zone.
	const master = sourceOf(calendar.master);
	const plain = { ...master, endTzid: master.startTzid };
	const pay = ({ display }: OccurrenceSource): void =>
		calendar.work.spend(calendar.occurrenceWork + display.summary.length);
	const duration = durationOf(calendar.master);
	const occurrences: CalendarOccurrenceInput[] = [];
	const claimed = new Set<string>();
	let truncated = false;
	let steps = 0;
	let lastIteratedStart = "";

	for (const slot of datesOf(calendar, collectionTimezone)) {
		if (slot.removed) continue;
		if (
			slot.instantMs > bounds.throughMs ||
			occurrences.length >= bounds.maxOccurrences ||
			steps >= bounds.maxSteps
		) {
			truncated = true;
			break;
		}
		steps += 1;
		claimed.add(slot.isoUtc);

		if (slot.instantMs >= bounds.fromMs) {
			// An overridden slot hands back the override's own DTSTART and DTEND, so
			// the zones to read them in are the override's.
			const override = overrideBySlot.get(slot.isoUtc);
			const source = override ?? plain;
			pay(source);
			const { startDate, endDate } = occurrenceTimes(
				event,
				slot.time,
				override?.component,
				duration,
			);
			occurrences.push(
				occurrenceOf(
					collectionTimezone,
					slot.isoUtc,
					source,
					startDate,
					endDate,
				),
			);
			lastIteratedStart = occurrences[occurrences.length - 1]?.startAt ?? "";
		}
	}

	// Overrides the rule never reached. Kept regardless of the horizon: they are
	// a bounded, explicit list, and one moved instance is exactly the thing a
	// user goes looking for.
	for (const [slot, override] of overrideBySlot) {
		if (claimed.has(slot)) continue;
		pay(override);
		const overrideEvent = new ICAL.Event(override.component);
		const occurrence = occurrenceOf(
			collectionTimezone,
			slot,
			override,
			overrideEvent.startDate,
			overrideEvent.endDate,
		);
		const startMs = Date.parse(occurrence.startAt);
		if (startMs < bounds.fromMs || startMs > bounds.throughMs) continue;
		occurrences.push(occurrence);
	}

	occurrences.sort((left, right) => left.startAt.localeCompare(right.startAt));

	return { occurrences, truncated, lastIteratedStart };
};

/** The one occurrence a resource that does not recur produces. */
const singleOccurrence = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): CalendarOccurrenceInput => {
	const event = new ICAL.Event(calendar.master);
	return occurrenceOf(
		collectionTimezone,
		"",
		sourceOf(calendar.master),
		event.startDate,
		event.endDate,
	);
};

/**
 * Flattens a resource into the occurrence rows a date-range read returns.
 *
 * A non-recurring resource is one row under an empty `recurrenceId`. A
 * recurring one is a row per occurrence, each keyed by its RECURRENCE-ID slot
 * as a UTC instant — the same canonical form an override's own RECURRENCE-ID
 * resolves to, so an override lands on the occurrence it replaces instead of
 * beside it.
 *
 * The horizon is anchored at the series' own start, not at today: two years of
 * a series is a bounded write whatever a caller's clock says. A series running
 * past it comes back marked with `expandedThrough`, which is what tells a later
 * read to expand that resource live instead of trusting the index.
 */
export const expandCalendar = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): CalendarExpansion => {
	if (!hasRecurrence(calendar)) {
		return {
			occurrences: [singleOccurrence(calendar, collectionTimezone)],
			expandedThrough: "",
		};
	}

	const event = new ICAL.Event(calendar.master);
	const seriesStart = resolveTime(
		event.startDate,
		dtStartTzid(calendar.master),
		collectionTimezone,
	).instantMs;

	const walk = walkOccurrences(calendar, collectionTimezone, {
		fromMs: Number.NEGATIVE_INFINITY,
		throughMs: seriesStart + HORIZON_MS,
		maxOccurrences: CALENDAR_EXPANSION_MAX_OCCURRENCES,
		maxSteps: Number.POSITIVE_INFINITY,
	});

	// Every truncated walk is marked, including one that collected nothing — a
	// series whose first occurrence lands past the horizon. Its index is empty
	// from the series start, which is the honest floor to write; `""` would
	// claim the whole series is held and the live expansion would never run.
	return {
		occurrences: walk.occurrences,
		expandedThrough: walk.truncated
			? toUtcIso(
					walk.lastIteratedStart
						? Date.parse(walk.lastIteratedStart)
						: seriesStart,
				)
			: "",
	};
};

/**
 * The occurrences of a resource that fall inside one window, computed rather
 * than read.
 *
 * This is what serves a view of a series whose stored index stops before the
 * window — an open-ended weekly meeting written years ago, whose horizon ran
 * out long before today. The alternative is extending the index on read, which
 * turns every view of an old series into an unbounded write; a bounded
 * computation that persists nothing is the cheaper half of that trade, and the
 * one that cannot leave anything behind to be wrong later.
 */
export const expandCalendarWindow = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	window: { fromMs: number; toMs: number },
): CalendarOccurrenceInput[] => {
	if (!hasRecurrence(calendar)) {
		return [singleOccurrence(calendar, collectionTimezone)];
	}

	return walkOccurrences(calendar, collectionTimezone, {
		fromMs: window.fromMs,
		throughMs: window.toMs,
		maxOccurrences: CALENDAR_EXPANSION_MAX_OCCURRENCES,
		maxSteps: CALENDAR_WINDOW_MAX_STEPS,
	}).occurrences;
};
