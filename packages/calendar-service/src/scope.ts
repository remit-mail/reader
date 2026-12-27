import { RecurrenceScope } from "@remit/domain-enums";
import ICAL from "ical.js";
import {
	applyEventFields,
	buildEventCalendar,
	type CalendarEventFields,
} from "./build.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import {
	CALENDAR_EXPANSION_HORIZON_DAYS,
	CALENDAR_EXPANSION_MAX_OCCURRENCES,
	CALENDAR_WINDOW_MAX_STEPS,
	datesOf,
	occurrenceTimes,
	overridesBySlot,
	type RuleProgress,
	type SeriesDate,
} from "./expand.js";
import {
	type ParsedCalendar,
	parseCalendar,
	serializeCalendar,
} from "./parse.js";
import { hasRecurrence } from "./project.js";
import {
	canonicalZone,
	dtStartTzid,
	durationOf,
	onClockOf,
	onSeriesClock,
	putUntilOnClock,
	resolveTime,
	type SeriesClock,
	seriesWallTime,
	toUtcIso,
	tzidOf,
	undefinedZoneOf,
} from "./time.js";
import { type CalendarWork, nextDate, refusing, ruleIterator } from "./work.js";

export type RecurrenceScopeValue =
	(typeof RecurrenceScope)[keyof typeof RecurrenceScope];

/**
 * What a scoped write turns into on the store.
 *
 * `Split` is the only one that is not a single resource: iCalendar has no way
 * to say "the rest of this series is different", so a `Following` edit really
 * is two resources — the truncated original and a new one under a UID of its
 * own. Both go through the one write path rather than through a second.
 * `splitAt` is the date it was split at: a day when the series is of whole days,
 * and a UTC moment otherwise.
 */
export type ScopedWrite =
	| { kind: "Replace"; icalData: string }
	| { kind: "Split"; icalData: string; following: string; splitAt: string }
	| { kind: "Delete" };

export interface ScopedWriteInput {
	scope: RecurrenceScopeValue;
	/** ISO 8601 UTC instant naming the occurrence the write was made from, or `""`. */
	recurrenceId: string;
	/** UID the resource a `Following` split creates is written under. */
	followingUid: string;
}

const FOLLOWING_UID_SEPARATOR = "/following/";

export const followingUidPrefix = (icalUid: string): string =>
	`${icalUid.split(FOLLOWING_UID_SEPARATOR)[0]}${FOLLOWING_UID_SEPARATOR}`;

export const followingUidOf = (icalUid: string, id: string): string =>
	`${followingUidPrefix(icalUid)}${id}`;

const LATER_PART = /^[0-9a-z]+_(\d{4}-\d{2}-\d{2}(?:T[\d:]+Z)?)\.ics$/;

/**
 * What the later part of a split is called. The date it was split at is in there,
 * because no edit changes a name and nobody but this server gives one.
 */
export const laterPartNameOf = (id: string, splitAt: string): string =>
	`${id}_${splitAt}.ics`;

interface FoundOccurrence {
	/** The rule slot, in whatever form the master's DTSTART is written in. */
	slot: ICAL.Time;
	slotUtc: string;
	/** The occurrence as the series produces it; absent when only an override names the slot. */
	details: ReturnType<typeof occurrenceTimes> | null;
	/** Position among the dates that show, `-1` when only an override names it. */
	index: number;
	override: ICAL.Component | null;
	/** Whether an RDATE put it in the series and the rule doesn't give it. */
	added: boolean;
	/** How far every rule has come here. Empty when only an override names it. */
	rules: RuleProgress[];
}

/** A deep copy of a resource, taken the one way that cannot share structure. */
const cloneCalendar = (
	calendar: ParsedCalendar,
): Promise<CalendarResult<ParsedCalendar>> =>
	parseCalendar(serializeCalendar(calendar.component), calendar.work);

const takesTzid = (time: ICAL.Time, tzid: string): boolean =>
	!time.isDate && tzid !== "" && time.zone !== ICAL.Timezone.utcTimezone;

export const timeProperty = (
	name: string,
	time: ICAL.Time,
	tzid: string,
): ICAL.Property => {
	const property = new ICAL.Property(name);
	property.setValue(time);
	if (takesTzid(time, tzid)) property.setParameter("tzid", tzid);
	return property;
};

const setTimeValue = (
	component: ICAL.Component,
	name: string,
	time: ICAL.Time,
	tzid: string,
): void => {
	const existing = component.getFirstProperty(name);
	if (existing) {
		existing.setValue(time);
		// An end can have another zone than the start, which this time is in.
		if (takesTzid(time, tzid)) existing.setParameter("tzid", tzid);
		else existing.removeParameter("tzid");
		return;
	}
	component.addProperty(timeProperty(name, time, tzid));
};

/**
 * The occurrence a scoped write is anchored at.
 *
 * Walks the series rather than trusting the caller's instant: a RECURRENCE-ID
 * naming no occurrence is the shape of a stale client acting on a series
 * somebody has since edited, and writing an override or an EXDATE for a slot
 * the rule never produces leaves a resource nothing can reconcile afterwards.
 */
export const findOccurrence = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	recurrenceId: string,
): CalendarResult<FoundOccurrence> => {
	const targetMs = Date.parse(recurrenceId);
	if (Number.isNaN(targetMs)) {
		return calendarFailure(
			"InvalidDateTime",
			`"${recurrenceId}" is not a RECURRENCE-ID this server can read`,
		);
	}
	const targetUtc = toUtcIso(targetMs);

	const overrideBySlot = overridesBySlot(calendar, collectionTimezone);
	let index = 0;
	for (const date of datesOf(calendar, collectionTimezone)) {
		if (date.instantMs > targetMs || index >= CALENDAR_WINDOW_MAX_STEPS) break;
		if (date.isoUtc === targetUtc && !date.removed) {
			const event = new ICAL.Event(calendar.master);
			for (const override of calendar.overrides) {
				event.relateException(override);
			}
			const override = overrideBySlot.get(targetUtc);
			return {
				ok: true,
				value: {
					slot: date.time,
					slotUtc: targetUtc,
					details: occurrenceTimes(
						event,
						date.time,
						override,
						durationOf(calendar.master),
					),
					index,
					override: override ?? null,
					added: date.rule < 0,
					rules: date.rules,
				},
			};
		}
		if (!date.removed) index += 1;
	}

	// An override the rule never reaches is still an occurrence somebody can
	// see, so it is still one they can edit or drop.
	const stranded = overrideBySlot.get(targetUtc);
	const strandedSlot = stranded?.getFirstPropertyValue("recurrence-id");
	if (stranded && strandedSlot instanceof ICAL.Time) {
		return {
			ok: true,
			value: {
				slot: strandedSlot.clone(),
				slotUtc: targetUtc,
				details: null,
				index: -1,
				override: stranded,
				added: false,
				rules: [],
			},
		};
	}

	return calendarFailure(
		"UnknownOccurrence",
		`this series has no occurrence at ${recurrenceId}`,
	);
};

const slotUtcOf = (
	override: ICAL.Component,
	collectionTimezone: string,
): string => {
	const property = override.getFirstProperty("recurrence-id");
	const recurrenceId = property?.getFirstValue();
	if (!(recurrenceId instanceof ICAL.Time)) return "";
	return resolveTime(recurrenceId, tzidOf(property), collectionTimezone).isoUtc;
};

/** Drops the override VEVENTs on one side of a split point. */
const keepOverrides = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	keep: (slotMs: number) => boolean,
): void => {
	const kept: ICAL.Component[] = [];
	for (const override of calendar.overrides) {
		const slot = slotUtcOf(override, collectionTimezone);
		if (slot !== "" && keep(Date.parse(slot))) {
			kept.push(override);
			continue;
		}
		calendar.component.removeSubcomponent(override);
	}
	calendar.overrides = kept;
};

/** Drops the values of one repeating date property that `keep` doesn't want. */
export const keepDateValues = (
	master: ICAL.Component,
	name: string,
	collectionTimezone: string,
	keep: (slotMs: number) => boolean,
): void => {
	for (const property of master.getAllProperties(name)) {
		const tzid = tzidOf(property) || dtStartTzid(master);
		const kept = property.getValues().filter((value: unknown) => {
			if (!(value instanceof ICAL.Time)) return true;
			return keep(resolveTime(value, tzid, collectionTimezone).instantMs);
		});
		if (kept.length === 0) {
			master.removeProperty(property);
			continue;
		}
		property.setValues(kept);
	}
};

/**
 * The last value a rule still covers that ends before `slot`, in the frame its own
 * DTSTART is written in.
 *
 * UNTIL has to be comparable to the values the rule produces, and an expander
 * compares them as they are written rather than as this server resolves them.
 * A UTC instant against a floating or all-day series is therefore off by the
 * collection's offset, and in a zone behind UTC that leaves the split
 * occurrence in both halves of the split. So the value is derived from the slot
 * itself: a date for a date series, the same wall clock for a floating one, and
 * UTC where the slot really is an instant — which is also what RFC 5545 3.3.10
 * asks for in each of those cases.
 *
 * `zone` is the one the start names without defining it. The parser puts a UTC
 * end back on that clock, so it has to read as before the slot there too.
 */
const untilBefore = (
	slot: ICAL.Time,
	dateBefore: RuleProgress["dateBefore"],
	zone: string,
): ICAL.Time => {
	const until = slot.clone();
	if (until.isDate) {
		until.adjust(-1, 0, 0, 0);
		return until;
	}
	if (until.zone !== ICAL.Timezone.localTimezone) {
		// In UTC before the second goes off: a clock that skips the hour of the
		// slot reads the second before it as later.
		const end = until.convertToZone(ICAL.Timezone.utcTimezone);
		end.adjust(0, 0, 0, -1);
		return end;
	}
	until.adjust(0, 0, 0, -1);
	if (zone === "") return until;
	const { instantMs } = resolveTime(until, zone, "");
	// A clock that goes forward skips an hour, and a time in it reads as later.
	const isSkipped = onClockOf(zone, instantMs).compare(slot) >= 0;
	const endMs = isSkipped
		? (dateBefore?.instantMs ?? instantMs - 3_600_000)
		: instantMs;
	return ICAL.Time.fromJSDate(new Date(endMs), true);
};

/**
 * Ends every rule of the master just before an occurrence.
 *
 * A COUNT rule is truncated by count and an open or UNTIL rule by UNTIL,
 * because rewriting one as the other changes what the series means: a rule
 * counting ten meetings and a rule running to a date agree today and stop
 * agreeing the moment anything is added to or dropped from the series.
 */
const truncateRules = (
	master: ICAL.Component,
	{ rules }: FoundOccurrence,
): void => {
	for (const [index, property] of master.getAllProperties("rrule").entries()) {
		const rule = property.getFirstValue();
		const { datesBefore, dateBefore, dateFrom } = rules[index] ?? {};
		if (!(rule instanceof ICAL.Recur) || !dateFrom) continue;

		// A COUNT of 0 would read as a series without an end.
		if (rule.count !== null && datesBefore) {
			rule.count = datesBefore;
			rule.until = null;
		} else {
			rule.until = untilBefore(
				dateFrom.time,
				dateBefore ?? null,
				undefinedZoneOf(master),
			);
			rule.count = null;
		}
		property.setValue(rule);
	}
};

/** The rule the remainder of a split series carries. */
const applyRemainderRule = (
	master: ICAL.Component,
	datesBefore: number,
): void => {
	const property = master.getFirstProperty("rrule");
	if (!property) return;
	const rule = property.getFirstValue();
	if (!(rule instanceof ICAL.Recur)) return;
	if (rule.count === null) return;
	rule.count = Math.max(rule.count - datesBefore, 1);
	property.setValue(rule);
};

const replaceWith = (calendar: ParsedCalendar): ScopedWrite => ({
	kind: "Replace",
	icalData: serializeCalendar(calendar.component),
});

const applyToMaster = async (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	patch: Partial<CalendarEventFields>,
): Promise<CalendarResult<ScopedWrite>> => {
	const applied = await applyEventFields(
		calendar.master,
		patch,
		collectionTimezone,
	);
	if (!applied.ok) return applied;
	return { ok: true, value: replaceWith(calendar) };
};

const touchesTime = (patch: Partial<CalendarEventFields>): boolean =>
	patch.start !== undefined ||
	patch.end !== undefined ||
	patch.allDay !== undefined ||
	patch.timeZone !== undefined;

const civilDay = (time: ICAL.Time): number =>
	Date.UTC(time.year, time.month - 1, time.day) / 86_400_000;

interface Distance {
	days: number;
	/** The difference in hours, below zero for an earlier one. An all-day event has none. */
	seconds: number;
}

const secondOfDay = (time: ICAL.Time): number =>
	time.hour * 3600 + time.minute * 60 + time.second;

const distanceBetween = (from: ICAL.Time, to: ICAL.Time): Distance => ({
	days: civilDay(to) - civilDay(from),
	seconds: from.isDate || to.isDate ? 0 : secondOfDay(to) - secondOfDay(from),
});

const shiftProperty = (
	component: ICAL.Component,
	name: string,
	{ days, seconds }: Distance,
): void => {
	const property = component.getFirstProperty(name);
	const value = property?.getFirstValue();
	if (!property || !(value instanceof ICAL.Time)) return;
	const shifted = value.clone();
	shifted.adjust(days, 0, 0, seconds);
	property.setValue(shifted);
};

interface SeriesShape extends SeriesClock {
	rule: ICAL.Recur | null;
	durationSeconds: number;
}

interface SeriesSlot {
	time: ICAL.Time;
	instantMs: number;
}

const seriesShape = (master: ICAL.Component): SeriesShape | null => {
	const start = master.getFirstPropertyValue("dtstart");
	if (!(start instanceof ICAL.Time)) return null;
	const value = master.getFirstPropertyValue("rrule");
	const rule = value instanceof ICAL.Recur ? value.clone() : null;
	if (rule) putUntilOnClock(rule, undefinedZoneOf(master));
	return {
		start: start.clone(),
		tzid: dtStartTzid(master),
		rule,
		durationSeconds: durationOf(master).toSeconds(),
	};
};

const ruleSlots = (
	shape: SeriesShape,
	collectionTimezone: string,
	work: CalendarWork,
	stop: (instantMs: number, count: number) => boolean,
): SeriesSlot[] => {
	if (!shape.rule) return [];
	const slots: SeriesSlot[] = [];
	const iterator = ruleIterator(shape.rule, shape.start, work);
	let next: ICAL.Time | null = nextDate(iterator);
	while (next && slots.length < CALENDAR_WINDOW_MAX_STEPS) {
		const instantMs = resolveTime(
			next,
			shape.tzid,
			collectionTimezone,
		).instantMs;
		if (stop(instantMs, slots.length)) break;
		slots.push({ time: next.clone(), instantMs });
		next = nextDate(iterator);
	}
	return slots;
};

const WEEKDAYS: readonly string[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const WORKWEEK: readonly number[] = [1, 2, 3, 4, 5];

const BY_WEEKDAY = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/;

interface ByWeekday {
	ordinal: number;
	weekday: number;
}

interface FollowedRule {
	rule: ICAL.Recur;
	startShift: number;
	/** How far the dates of the rule move. */
	movedDays: number;
}

const readByWeekday = (value: string): ByWeekday | null => {
	const match = BY_WEEKDAY.exec(value);
	if (!match) return null;
	return {
		ordinal: Number(match[1] ?? 0),
		weekday: WEEKDAYS.indexOf(match[2] ?? ""),
	};
};

const weekdayOf = (time: ICAL.Time): number => time.dayOfWeek() - 1;

const weekdayOfDate = (year: number, month: number, day: number): number =>
	new Date(Date.UTC(year, month - 1, day)).getUTCDay();

const ordinalOf = (
	position: number,
	length: number,
	original: number,
): number => {
	const fromStart = Math.floor((position - 1) / 7) + 1;
	const fromLast = -(Math.floor((length - position) / 7) + 1);
	const preferred = original < 0 ? fromLast : fromStart;
	if (Math.abs(preferred) < 5 || Math.abs(original) >= 5) return preferred;
	return original < 0 ? fromStart : fromLast;
};

const nthWeekday = (
	year: number,
	month: number,
	weekday: number,
	ordinal: number,
): number | null => {
	const length = ICAL.Time.daysInMonth(month, year);
	if (ordinal > 0) {
		const first = 1 + ((weekday - weekdayOfDate(year, month, 1) + 7) % 7);
		const day = first + 7 * (ordinal - 1);
		return day <= length ? day : null;
	}
	const last =
		length - ((weekdayOfDate(year, month, length) - weekday + 7) % 7);
	const day = last + 7 * (ordinal + 1);
	return day >= 1 ? day : null;
};

const firstNumberedSlot = (
	from: ICAL.Time,
	month: number,
	yearly: boolean,
	weekday: number,
	ordinal: number,
): ICAL.Time | null => {
	for (let step = 0; step < 48; step += 1) {
		const monthIndex = yearly ? month - 1 : from.month - 1 + step;
		const year = from.year + (yearly ? step : Math.floor(monthIndex / 12));
		const candidateMonth = (monthIndex % 12) + 1;
		const day = nthWeekday(year, candidateMonth, weekday, ordinal);
		if (day !== null) {
			const slot = from.clone();
			slot.adjust(
				civilDay(ICAL.Time.fromData({ year, month: candidateMonth, day })) -
					civilDay(from),
				0,
				0,
				0,
			);
			return slot;
		}
	}
	return null;
};

const unmovable = <T>(after: ICAL.Time, reason: string): CalendarResult<T> =>
	calendarFailure(
		"UnmovableRecurrenceRule",
		`This series repeats ${reason}, so it cannot move to ${after.toString().slice(0, 10)}. Pick a new repeat together with the new date, or move only this event.`,
	);

const followStart = (
	rule: ICAL.Recur,
	seriesStart: ICAL.Time,
	newStart: ICAL.Time,
	anchor: ICAL.Time,
): CalendarResult<FollowedRule> => {
	const days = civilDay(newStart) - civilDay(seriesStart);
	if (days === 0) {
		return { ok: true, value: { rule, startShift: 0, movedDays: 0 } };
	}
	const anchorBefore = anchor.clone();
	anchorBefore.adjust(-days, 0, 0, 0);
	const moved = rule.clone();
	const parts = moved.parts;
	const kept = (
		startShift: number,
		movedDays = days + startShift,
	): CalendarResult<FollowedRule> => ({
		ok: true,
		value: { rule: moved, startShift, movedDays },
	});

	const pinned = (["BYSETPOS", "BYYEARDAY", "BYWEEKNO"] as const).some(
		(name) => (parts[name]?.length ?? 0) > 0,
	);
	if (pinned) return unmovable(anchor, "on a pattern of positions");

	const byMonthDay = parts.BYMONTHDAY ?? [];
	if (byMonthDay.length > 0) {
		if (byMonthDay.length !== 1 || byMonthDay[0] !== anchorBefore.day) {
			return unmovable(anchor, "on several days of the month");
		}
		parts.BYMONTHDAY = [anchor.day];
	}

	const byMonth = parts.BYMONTH ?? [];
	if (byMonth.length > 0 && anchor.month !== anchorBefore.month) {
		if (byMonth.length !== 1 || byMonth[0] !== anchorBefore.month) {
			return unmovable(anchor, "in several months");
		}
		parts.BYMONTH = [anchor.month];
	}

	const byDay = parts.BYDAY ?? [];
	const weekdays = byDay
		.map(readByWeekday)
		.filter((weekday): weekday is ByWeekday => weekday !== null);
	if (weekdays.length !== byDay.length) {
		return unmovable(anchor, "on days the calendar cannot read");
	}
	if (weekdays.length === 0) return kept(0);

	const numbered = weekdays.find((weekday) => weekday.ordinal !== 0);
	if (numbered) {
		if (weekdays.length !== 1) {
			return unmovable(anchor, "on more than one numbered weekday");
		}
		const yearly = moved.freq === "YEARLY";
		if (yearly && (parts.BYMONTH?.length ?? 0) === 0) {
			return unmovable(anchor, "on a numbered weekday of the year");
		}
		const ordinal = ordinalOf(
			anchor.day,
			ICAL.Time.daysInMonth(anchor.month, anchor.year),
			numbered.ordinal,
		);
		const weekday = weekdayOf(anchor);
		parts.BYDAY = [`${ordinal}${WEEKDAYS[weekday]}`];
		const first = firstNumberedSlot(
			seriesStart,
			anchor.month,
			yearly,
			weekday,
			ordinal,
		);
		if (!first) return unmovable(anchor, "on a weekday that never comes");
		return kept(civilDay(first) - civilDay(newStart), days);
	}

	const set = weekdays.map((weekday) => weekday.weekday);
	const workweek =
		set.length === WORKWEEK.length &&
		WORKWEEK.every((weekday) => set.includes(weekday));
	if (moved.freq !== "WEEKLY" || workweek) {
		if (!set.includes(weekdayOf(anchor))) {
			return unmovable(anchor, "on a set of weekdays without that day");
		}
		return kept(-days);
	}

	const shift = (((weekdayOf(newStart) - weekdayOf(seriesStart)) % 7) + 7) % 7;
	if (moved.interval > 1 && set.length > 1) {
		const weekStart = moved.wkst - 1;
		const wraps = set.map(
			(weekday) => ((weekday - weekStart + 7) % 7) + shift >= 7,
		);
		if (wraps.some((wrap) => wrap !== wraps[0])) {
			return unmovable(anchor, "on several days every few weeks");
		}
	}
	parts.BYDAY = set.map((weekday) => WEEKDAYS[(weekday + shift) % 7] ?? "");
	return kept(0);
};

const shiftStart = (master: ICAL.Component, days: number): void => {
	if (days === 0) return;
	shiftProperty(master, "dtstart", { days, seconds: 0 });
	shiftProperty(master, "dtend", { days, seconds: 0 });
};

/** Moves the rule along with the start, and says how many days its dates move. */
const followRule = (
	master: ICAL.Component,
	before: SeriesShape,
	daysIn: number,
): CalendarResult<number> => {
	const property = master.getFirstProperty("rrule");
	const rule = property?.getFirstValue();
	const start = master.getFirstPropertyValue("dtstart");
	if (!(start instanceof ICAL.Time)) return { ok: true, value: 0 };
	if (!property || !(rule instanceof ICAL.Recur)) {
		return { ok: true, value: distanceBetween(before.start, start).days };
	}
	const anchor = start.clone();
	anchor.adjust(daysIn, 0, 0, 0);
	const followed = followStart(rule, before.start, start, anchor);
	if (!followed.ok) return followed;
	property.setValue(followed.value.rule);
	shiftStart(master, followed.value.startShift);
	return { ok: true, value: followed.value.movedDays };
};

const untilAt = (slot: SeriesSlot, shape: SeriesShape): ICAL.Time => {
	const floating =
		shape.tzid === "" && slot.time.zone !== ICAL.Timezone.utcTimezone;
	if (slot.time.isDate || floating) return slot.time.clone();
	return ICAL.Time.fromJSDate(new Date(slot.instantMs), true);
};

const followUntil = (
	master: ICAL.Component,
	before: SeriesShape,
	collectionTimezone: string,
	work: CalendarWork,
): void => {
	if (!before.rule || before.rule.until === null) return;
	const property = master.getFirstProperty("rrule");
	const rule = property?.getFirstValue();
	const now = seriesShape(master);
	if (!property || !(rule instanceof ICAL.Recur) || !now) return;
	if (rule.until === null) return;

	const previous = ruleSlots(before, collectionTimezone, work, () => false);
	if (previous.length === 0 || previous.length >= CALENDAR_WINDOW_MAX_STEPS) {
		return;
	}
	const open = rule.clone();
	open.until = null;
	const next = ruleSlots(
		{ ...now, rule: open },
		collectionTimezone,
		work,
		(_instantMs, count) => count >= previous.length,
	);
	const last = next[previous.length - 1];
	if (!last) return;
	rule.until = untilAt(last, now);
	property.setValue(rule);
};

/** Whether a series starts at another time, or on another clock. */
const hasMoved = (before: SeriesShape, after: SeriesShape): boolean => {
	const { days, seconds } = distanceBetween(before.start, after.start);
	const isSameClock =
		after.tzid === before.tzid ||
		(canonicalZone(after.tzid) !== null &&
			canonicalZone(after.tzid) === canonicalZone(before.tzid));
	return (
		days !== 0 ||
		seconds !== 0 ||
		!isSameClock ||
		after.start.isDate !== before.start.isDate
	);
};

const replaceTime = (
	component: ICAL.Component,
	name: string,
	time: ICAL.Time,
	tzid: string,
): void => {
	component.removeAllProperties(name);
	component.addProperty(timeProperty(name, time, tzid));
};

const followSlots = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	before: SeriesShape,
	after: SeriesShape,
	movedDays: number,
	hasNewRule: boolean,
): void => {
	const instantOf = (value: ICAL.Time, tzid: string): number =>
		resolveTime(value, tzid, collectionTimezone).instantMs;

	const exceptionInstants: number[] = [];
	const addedInstants = new Set<number>();
	for (const override of calendar.overrides) {
		const property = override.getFirstProperty("recurrence-id");
		const value = property?.getFirstValue();
		if (value instanceof ICAL.Time) {
			exceptionInstants.push(instantOf(value, tzidOf(property)));
		}
	}
	for (const name of ["exdate", "rdate"]) {
		for (const property of calendar.master.getAllProperties(name)) {
			const tzid = tzidOf(property) || before.tzid;
			for (const value of property.getValues()) {
				if (!(value instanceof ICAL.Time)) continue;
				const instantMs = instantOf(value, tzid);
				exceptionInstants.push(instantMs);
				if (name === "rdate") addedInstants.add(instantMs);
			}
		}
	}
	const latest = Math.max(Number.NEGATIVE_INFINITY, ...exceptionInstants);

	const previous = ruleSlots(
		before,
		collectionTimezone,
		calendar.work,
		(instantMs) => instantMs > latest,
	);
	const indexByInstant = new Map(
		previous.map((slot, index) => [slot.instantMs, index]),
	);
	const next = ruleSlots(
		after,
		collectionTimezone,
		calendar.work,
		(_instantMs, count) => count >= previous.length,
	);
	const move = distanceBetween(before.start, after.start);
	const isMoved = hasMoved(before, after);
	const first = after.start.clone();
	first.adjust(movedDays - move.days, 0, 0, 0);
	/** A date the rule doesn't give keeps its distance to the series. */
	const shifted = (value: ICAL.Time, tzid: string): ICAL.Time => {
		if (!isMoved) {
			return onSeriesClock(value, tzid, before, collectionTimezone);
		}
		const from = seriesWallTime(value, tzid, before, collectionTimezone);
		if (from.isDate !== before.start.isDate) {
			from.adjust(movedDays, 0, 0, 0);
			return from;
		}
		const { days, seconds } = distanceBetween(before.start, from);
		calendar.work.spend(Math.abs(days) / 30);
		const target = first.clone();
		target.adjust(days, 0, 0, seconds);
		return target;
	};
	const moved = (value: ICAL.Time, tzid: string): ICAL.Time => {
		const instantMs = instantOf(value, tzid);
		// An added date outlives the rule that gave it as well.
		if (hasNewRule && addedInstants.has(instantMs)) return shifted(value, tzid);
		const index = indexByInstant.get(instantMs);
		const slot = index === undefined ? undefined : next[index];
		return slot ? slot.time.clone() : shifted(value, tzid);
	};

	for (const override of calendar.overrides) {
		const property = override.getFirstProperty("recurrence-id");
		const recurrenceId = property?.getFirstValue();
		if (!(recurrenceId instanceof ICAL.Time)) continue;
		const slot = moved(recurrenceId, tzidOf(property));
		const start = override.getFirstPropertyValue("dtstart");
		const untouched =
			start instanceof ICAL.Time &&
			instantOf(start, dtStartTzid(override)) ===
				instantOf(recurrenceId, tzidOf(property)) &&
			durationOf(override).toSeconds() === before.durationSeconds;
		replaceTime(override, "recurrence-id", slot, after.tzid);
		if (!untouched) continue;
		const end = slot.clone();
		end.addDuration(ICAL.Duration.fromSeconds(after.durationSeconds));
		override.removeAllProperties("duration");
		replaceTime(override, "dtstart", slot, after.tzid);
		replaceTime(override, "dtend", end, after.tzid);
	}

	for (const name of ["exdate", "rdate"]) {
		for (const property of calendar.master.getAllProperties(name)) {
			const values = property.getValues();
			if (!values.every((value: unknown) => value instanceof ICAL.Time)) {
				continue;
			}
			const tzid = tzidOf(property) || before.tzid;
			calendar.master.removeProperty(property);
			for (const value of values as ICAL.Time[]) {
				calendar.master.addProperty(
					timeProperty(name, moved(value, tzid), after.tzid),
				);
			}
		}
	}
};

/** How far into the series the date lies that a change was made from. */
const occurrenceOffset = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	recurrenceId: string,
	series: SeriesShape,
): CalendarResult<Distance & { added: boolean }> => {
	if (recurrenceId === "") {
		return { ok: true, value: { days: 0, seconds: 0, added: false } };
	}
	const found = findOccurrence(calendar, collectionTimezone, recurrenceId);
	if (!found.ok) return found;
	const { details, override, added } = found.value;
	const start =
		details?.startDate ?? override?.getFirstPropertyValue("dtstart");
	if (!(start instanceof ICAL.Time)) {
		return calendarFailure(
			"UnknownOccurrence",
			`${recurrenceId} has no start to move the series from`,
		);
	}
	const shown = seriesWallTime(
		start,
		override ? dtStartTzid(override) : series.tzid,
		series,
		collectionTimezone,
	);
	const { days, seconds } = distanceBetween(series.start, shown);
	// The series takes over the hour of a date the rule gives. An added date has
	// an hour of its own, so the series keeps its distance to it.
	return {
		ok: true,
		value: { days, seconds: added ? seconds : 0, added },
	};
};

const applyToSeries = async (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	recurrenceId: string,
	patch: Partial<CalendarEventFields>,
): Promise<CalendarResult<ScopedWrite>> => {
	const before = seriesShape(calendar.master);
	if (!before) {
		return calendarFailure(
			"UnknownOccurrence",
			"this series has no start to move",
		);
	}
	const offset = occurrenceOffset(
		calendar,
		collectionTimezone,
		recurrenceId,
		before,
	);
	if (!offset.ok) return offset;
	const { days, seconds, added } = offset.value;

	const applied = await applyEventFields(
		calendar.master,
		patch,
		collectionTimezone,
	);
	if (!applied.ok) return applied;
	const toStart = { days: -days, seconds: -seconds };
	if (patch.start !== undefined) {
		shiftProperty(calendar.master, "dtstart", toStart);
	}
	if (patch.end !== undefined) {
		shiftProperty(calendar.master, "dtend", toStart);
	}
	const edited = seriesShape(calendar.master) ?? before;
	const { start } = edited;
	let movedDays = distanceBetween(before.start, start).days;
	if (patch.recurrenceRule === undefined) {
		// What follows moves the first rule only.
		if (
			calendar.master.getAllProperties("rrule").length > 1 &&
			hasMoved(before, edited)
		) {
			return calendarFailure(
				"UnmovableRecurrenceRule",
				"This series repeats by more than one rule, so it can't move as a whole. Pick a new repeat together with the new time, or move only this event.",
			);
		}
		const followed = followRule(calendar.master, before, added ? 0 : days);
		if (!followed.ok) return followed;
		if (added && followed.value !== movedDays) {
			start.adjust(days, 0, 0, seconds);
			return unmovable(start, "on a set of weekdays");
		}
		movedDays = followed.value;
		followUntil(calendar.master, before, collectionTimezone, calendar.work);
	}

	const after = seriesShape(calendar.master);
	if (after) {
		followSlots(
			calendar,
			collectionTimezone,
			before,
			after,
			movedDays,
			patch.recurrenceRule !== undefined,
		);
	}
	return { ok: true, value: replaceWith(calendar) };
};

/**
 * Patches a whole series. One that moves takes along when it ends, and the
 * dates that were changed or taken out.
 */
const applyToAll = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	recurrenceId: string,
	patch: Partial<CalendarEventFields>,
): Promise<CalendarResult<ScopedWrite>> =>
	hasRecurrence(calendar) && touchesTime(patch)
		? applyToSeries(calendar, collectionTimezone, recurrenceId, patch)
		: applyToMaster(calendar, collectionTimezone, patch);

/**
 * The occurrence a `This` or `Following` write names, or `null` when the scope
 * collapses to the whole series — which is what "everything from the first
 * occurrence on" means.
 */
const anchorOf = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	input: ScopedWriteInput,
): CalendarResult<FoundOccurrence | null> => {
	if (!hasRecurrence(calendar)) {
		return calendarFailure(
			"NotRecurring",
			"this event happens once, so there is no occurrence to single out — use scope=All",
		);
	}
	if (input.recurrenceId === "") {
		return calendarFailure(
			"MissingRecurrenceId",
			`scope=${input.scope} needs the recurrenceId of the occurrence it applies to`,
		);
	}

	const found = findOccurrence(
		calendar,
		collectionTimezone,
		input.recurrenceId,
	);
	if (!found.ok) return found;
	if (input.scope !== RecurrenceScope.Following) {
		return { ok: true, value: found.value };
	}
	if (found.value.index === 0) return { ok: true, value: null };
	if (found.value.index < 0) {
		return calendarFailure(
			"UnknownOccurrence",
			`${input.recurrenceId} is a moved instance rather than a point in the rule, so there is nothing to split there`,
		);
	}
	return { ok: true, value: found.value };
};

/**
 * The override VEVENT for one occurrence, built from the master when the
 * resource does not already carry one.
 */
const overrideFor = async (
	calendar: ParsedCalendar,
	occurrence: FoundOccurrence,
): Promise<CalendarResult<ICAL.Component>> => {
	if (occurrence.override) return { ok: true, value: occurrence.override };

	const clone = await cloneCalendar(calendar);
	if (!clone.ok) return clone;
	const override = clone.value.master;
	for (const name of ["rrule", "rdate", "exdate"]) {
		override.removeAllProperties(name);
	}

	const tzid = dtStartTzid(calendar.master);
	override.addProperty(timeProperty("recurrence-id", occurrence.slot, tzid));
	if (occurrence.details) {
		setTimeValue(override, "dtstart", occurrence.details.startDate, tzid);
		if (override.hasProperty("dtend")) {
			setTimeValue(override, "dtend", occurrence.details.endDate, tzid);
		}
	}

	calendar.component.addSubcomponent(override);
	calendar.overrides.push(override);
	return { ok: true, value: override };
};

/**
 * One part of an event alone, the way a provider holds it: a VCALENDAR with one
 * VEVENT. An empty `recurrenceId` is a single event, or a series without its
 * changed dates. A date that nobody changed yet reads as its series makes it.
 */
export const eventPartOf = (
	icalData: string,
	collectionTimezone: string,
	recurrenceId: string,
): Promise<CalendarResult<string>> =>
	refusing(async () => {
		const parsed = await parseCalendar(icalData);
		if (!parsed.ok) return parsed;
		const calendar = parsed.value;
		let part = calendar.master;
		if (recurrenceId !== "") {
			const found = findOccurrence(calendar, collectionTimezone, recurrenceId);
			if (!found.ok) return found;
			const override = await overrideFor(calendar, found.value);
			if (!override.ok) return override;
			part = override.value;
		}
		for (const event of [calendar.master, ...calendar.overrides]) {
			if (event !== part) calendar.component.removeSubcomponent(event);
		}
		return { ok: true, value: serializeCalendar(calendar.component) };
	});

/** Leaves a series with its dates before a split. */
const keepHead = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	occurrence: FoundOccurrence,
): void => {
	const splitMs = Date.parse(occurrence.slotUtc);
	const before = (slotMs: number) => slotMs < splitMs;
	truncateRules(calendar.master, occurrence);
	keepOverrides(calendar, collectionTimezone, before);
	keepDateValues(calendar.master, "rdate", collectionTimezone, before);
	keepDateValues(calendar.master, "exdate", collectionTimezone, before);
};

/**
 * Leaves a series with its dates from a split on, starting at the date it is
 * split at.
 *
 * An added date can't be the start while the rule goes on: the rule would take
 * over its hour and its day. The series then starts on the last date the rule
 * gives before the split, which is taken out.
 */
const keepTail = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	occurrence: FoundOccurrence,
	hasNewRule: boolean,
): { startsAtSplit: boolean } => {
	const { master } = calendar;
	const { slot, added } = occurrence;
	// A series with more rules is never split in two.
	const { datesBefore = 0, dateBefore, dateFrom } = occurrence.rules[0] ?? {};
	const splitMs = Date.parse(occurrence.slotUtc);
	const fromHere = (slotMs: number) => slotMs >= splitMs;
	const startsAtSplit = !added || !dateFrom || hasNewRule;

	keepOverrides(calendar, collectionTimezone, fromHere);
	keepDateValues(master, "exdate", collectionTimezone, fromHere);
	keepDateValues(
		master,
		"rdate",
		collectionTimezone,
		(slotMs) => slotMs > splitMs || (slotMs === splitMs && !startsAtSplit),
	);
	if (!dateFrom) master.removeProperty("rrule");

	const start = startsAtSplit ? slot : dateBefore?.time;
	if (!start) return { startsAtSplit };
	applyRemainderRule(master, datesBefore - (startsAtSplit ? 0 : 1));
	const tzid = dtStartTzid(master);
	const end = start.clone();
	end.addDuration(durationOf(master));
	setTimeValue(master, "dtstart", start, tzid);
	if (master.hasProperty("dtend")) setTimeValue(master, "dtend", end, tzid);
	if (!startsAtSplit) master.addProperty(timeProperty("exdate", start, tzid));
	return { startsAtSplit };
};

const unsplittable = <T>(reason: string): CalendarResult<T> =>
	calendarFailure(
		"UnsplittableSeries",
		`${reason}, so nothing was changed. Pick only this event, or the whole series.`,
	);

/**
 * An event as its text says, with a budget of its own. Checking a cut may not
 * use up what the cut needs.
 */
const readBack = (
	calendar: ParsedCalendar,
): Promise<CalendarResult<ParsedCalendar>> =>
	parseCalendar(serializeCalendar(calendar.component));

/** The dates a series shows, up to a moment and no more than asked for. */
const shownDates = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	throughMs: number,
	most: number,
): number[] => {
	const shown: number[] = [];
	for (const { removed, instantMs } of datesOf(calendar, collectionTimezone)) {
		if (instantMs > throughMs || shown.length >= most) break;
		if (!removed) shown.push(instantMs);
	}
	return shown;
};

/** The dates one half of a split has to show, up to a moment. */
interface ExpectedDates {
	dates: number[];
	throughMs: number;
	/** Whether more dates follow by then than these. */
	goesOn: boolean;
}

/**
 * The dates a series shows on both sides of a split. After it, no more than
 * what is written out of a series: the rest starts on a date of its own rule,
 * so a difference shows right away.
 */
const datesAround = async (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	{ index, slotUtc }: FoundOccurrence,
): Promise<CalendarResult<{ before: ExpectedDates; from: ExpectedDates }>> => {
	const whole = await readBack(calendar);
	if (!whole.ok) return whole;
	const splitMs = Date.parse(slotUtc);
	const throughMs = splitMs + CALENDAR_EXPANSION_HORIZON_DAYS * 86_400_000;
	const most = index + CALENDAR_EXPANSION_MAX_OCCURRENCES;
	const shown = shownDates(whole.value, collectionTimezone, throughMs, most);
	return {
		ok: true,
		value: {
			before: {
				dates: shown.filter((instantMs) => instantMs < splitMs),
				throughMs: Number.POSITIVE_INFINITY,
				goesOn: false,
			},
			from: {
				dates: shown.filter((instantMs) => instantMs >= splitMs),
				throughMs,
				goesOn: shown.length === most,
			},
		},
	};
};

/**
 * Refuses one half of a split that doesn't show the dates it should. It is read
 * back from its text, because that is what gets stored. A rule can't always say
 * where it was cut: in the hour the clock skips, its dates run out of order.
 */
const requireDates = async (
	half: ParsedCalendar,
	collectionTimezone: string,
	{ dates, throughMs, goesOn }: ExpectedDates,
): Promise<CalendarResult<null>> => {
	const stored = await readBack(half);
	if (!stored.ok) return stored;
	const shown = shownDates(
		stored.value,
		collectionTimezone,
		throughMs,
		dates.length + 1,
	);
	const isRight =
		dates.every((instantMs, index) => shown[index] === instantMs) &&
		(goesOn || shown.length === dates.length);
	return isRight
		? { ok: true, value: null }
		: unsplittable("This series can't be split at this date");
};

const scopedUpdate = async (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	input: ScopedWriteInput,
	patch: Partial<CalendarEventFields>,
): Promise<CalendarResult<ScopedWrite>> => {
	if (input.scope === RecurrenceScope.All) {
		return applyToAll(calendar, collectionTimezone, input.recurrenceId, patch);
	}

	const anchored = anchorOf(calendar, collectionTimezone, input);
	if (!anchored.ok) return anchored;
	if (anchored.value === null) {
		return applyToAll(calendar, collectionTimezone, input.recurrenceId, patch);
	}
	const occurrence = anchored.value;

	if (input.scope === RecurrenceScope.This) {
		const override = await overrideFor(calendar, occurrence);
		if (!override.ok) return override;
		// A rule belongs to a series; an override is one occurrence of it and
		// carries no rule of its own.
		const { recurrenceRule: _seriesOnly, ...occurrencePatch } = patch;
		const applied = await applyEventFields(
			override.value,
			occurrencePatch,
			collectionTimezone,
		);
		if (!applied.ok) return applied;
		return { ok: true, value: replaceWith(calendar) };
	}

	// Moving the rest of a series moves its first rule only.
	if (calendar.master.getAllProperties("rrule").length > 1) {
		return unsplittable("This series repeats by more than one rule");
	}
	const dates = await datesAround(calendar, collectionTimezone, occurrence);
	if (!dates.ok) return dates;
	const tail = await cloneCalendar(calendar);
	if (!tail.ok) return tail;
	keepHead(calendar, collectionTimezone, occurrence);
	const head = await requireDates(
		calendar,
		collectionTimezone,
		dates.value.before,
	);
	if (!head.ok) return head;
	if (
		calendar.overrides.some((event) => new ICAL.Event(event).modifiesFuture())
	) {
		return unsplittable(
			"An earlier change of this series counts for its later dates too",
		);
	}
	const { startsAtSplit } = keepTail(
		tail.value,
		collectionTimezone,
		occurrence,
		patch.recurrenceRule !== undefined,
	);
	if (patch.recurrenceRule === undefined) {
		const rest = await requireDates(
			tail.value,
			collectionTimezone,
			dates.value.from,
		);
		if (!rest.ok) return rest;
	}
	for (const component of [tail.value.master, ...tail.value.overrides]) {
		component.removeAllProperties("uid");
		component.addPropertyWithValue("uid", input.followingUid);
	}

	const following = await applyToAll(
		tail.value,
		collectionTimezone,
		startsAtSplit ? "" : occurrence.slotUtc,
		patch,
	);
	if (!following.ok) return following;

	const { slot, slotUtc } = occurrence;
	return {
		ok: true,
		value: {
			kind: "Split",
			icalData: serializeCalendar(calendar.component),
			following: serializeCalendar(tail.value.component),
			splitAt: slot.isDate ? slot.toString() : slotUtc,
		},
	};
};

/**
 * Turns an edit of one drawing of a series into the resource writes it means.
 *
 * `All` rewrites the master, moved from the occurrence it names when it names
 * one. `This` writes a RECURRENCE-ID override, which is
 * the only thing iCalendar has for "this one is different". `Following` splits,
 * because a rule cannot change halfway through.
 */
export const applyScopedUpdate = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	input: ScopedWriteInput,
	patch: Partial<CalendarEventFields>,
): Promise<CalendarResult<ScopedWrite>> =>
	refusing(() => scopedUpdate(calendar, collectionTimezone, input, patch));

const scopedDelete = async (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	input: ScopedWriteInput,
): Promise<CalendarResult<ScopedWrite>> => {
	if (input.scope === RecurrenceScope.All) {
		return { ok: true, value: { kind: "Delete" } };
	}

	const anchored = anchorOf(calendar, collectionTimezone, input);
	if (!anchored.ok) return anchored;
	if (anchored.value === null) {
		return { ok: true, value: { kind: "Delete" } };
	}
	const occurrence = anchored.value;
	if (input.scope === RecurrenceScope.Following) {
		const dates = await datesAround(calendar, collectionTimezone, occurrence);
		if (!dates.ok) return dates;
		keepHead(calendar, collectionTimezone, occurrence);
		const head = await requireDates(
			calendar,
			collectionTimezone,
			dates.value.before,
		);
		if (!head.ok) return head;
		return { ok: true, value: replaceWith(calendar) };
	}

	if (occurrence.override) {
		calendar.component.removeSubcomponent(occurrence.override);
		calendar.overrides = calendar.overrides.filter(
			(override) => override !== occurrence.override,
		);
	}
	calendar.master.addProperty(
		timeProperty("exdate", occurrence.slot, dtStartTzid(calendar.master)),
	);
	return { ok: true, value: replaceWith(calendar) };
};

/**
 * Turns a delete of one drawing of a series into the resource writes it means.
 *
 * `This` is an EXDATE and `Following` truncates the rule; neither removes the
 * resource, because the rest of the series is still somebody's calendar. `All`
 * removes it.
 */
export const applyScopedDelete = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	input: ScopedWriteInput,
): Promise<CalendarResult<ScopedWrite>> =>
	refusing(() => scopedDelete(calendar, collectionTimezone, input));

const GIVES_SEVERAL_A_DAY =
	/FREQ=(HOURLY|MINUTELY|SECONDLY)|BY(HOUR|MINUTE|SECOND)=\d+,/i;

/**
 * A series that is saved again as it was before a split, without the dates that
 * are in a later part now. `names` has those of the later parts in it.
 *
 * The first part ends before the day it was split at, because the new text can
 * have another hour. Only a series with several dates a day ends at the moment
 * itself.
 */
export const withoutLaterParts = (
	fields: CalendarEventFields,
	collectionTimezone: string,
	names: readonly string[],
): Promise<CalendarResult<CalendarEventFields>> =>
	refusing(async () => {
		const splits = names.flatMap((name) => LATER_PART.exec(name)?.[1] ?? []);
		if (splits.length === 0) return { ok: true, value: fields };
		const built = await buildEventCalendar(fields, "series");
		if (!built.ok) return built;
		const series = await parseCalendar(built.value);
		if (!series.ok) return series;

		const zone = fields.allDay ? collectionTimezone : fields.timeZone;
		const byMoment = GIVES_SEVERAL_A_DAY.test(fields.recurrenceRule);
		const isLater = ({ time, instantMs }: SeriesDate): boolean =>
			splits.some((split) => {
				const splitMs = Date.parse(split);
				if (split.length === 10) return time.toString().slice(0, 10) >= split;
				if (byMoment) return instantMs >= splitMs;
				return civilDay(time) >= civilDay(onClockOf(zone, splitMs));
			});
		let first: SeriesDate | undefined;
		for (const date of datesOf(series.value, collectionTimezone)) {
			if (!isLater(date)) continue;
			first = date;
			break;
		}
		if (!first) return { ok: true, value: fields };

		const kept = await scopedDelete(series.value, collectionTimezone, {
			scope: RecurrenceScope.Following,
			recurrenceId: first.isoUtc,
			followingUid: "",
		});
		if (!kept.ok) return kept;
		if (kept.value.kind === "Delete") {
			return calendarFailure(
				"UnsplittableSeries",
				"The later dates of this series are an event of their own, so it has to start before them.",
			);
		}
		const rule = series.value.master.getFirstPropertyValue("rrule");
		return { ok: true, value: { ...fields, recurrenceRule: String(rule) } };
	});
