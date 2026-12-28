import type { CalendarObjectItem } from "@remit/data-ports";
import { ZoneCertainty } from "@remit/domain-enums";
import ICAL from "ical.js";

/**
 * A resolved iCalendar time, in the two forms the store keeps.
 *
 * `isoUtc` is what a sort key holds: fixed width, so lexicographic order is
 * chronological order. `isoOffset` is what a client displays: the event's own
 * wall time with the offset it was written in, which `isoUtc` cannot express
 * for an all-day event without turning a civil date into an instant.
 *
 * `certainty` says how much either of them is worth. A zone that could not be
 * resolved still produces an instant — there is nothing else to produce — and
 * without this marker that guess is indistinguishable from a fact.
 */
export interface ResolvedTime {
	instantMs: number;
	isoUtc: string;
	isoOffset: string;
	isDate: boolean;
	certainty: CalendarObjectItem["zoneCertainty"];
}

const pad = (value: number, width = 2): string =>
	String(Math.abs(value)).padStart(width, "0");

const civilOf = (
	time: ICAL.Time,
): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
} => ({
	year: time.year,
	month: time.month,
	day: time.day,
	hour: time.isDate ? 0 : time.hour,
	minute: time.isDate ? 0 : time.minute,
	second: time.isDate ? 0 : time.second,
});

/** One formatter per zone: making one costs far more than using it. */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** Throws at a name `Intl` doesn't take. Every name of a zone shares one clock. */
const clockIn = (timeZone: string): Intl.DateTimeFormat => {
	const known = clocks.get(timeZone);
	if (known) return known;
	const made = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	const { timeZone: canonical } = made.resolvedOptions();
	const clock = clocks.get(canonical) ?? made;
	clocks.set(canonical, clock);
	clocks.set(timeZone, clock);
	return clock;
};

/**
 * The offset an IANA zone was at on a given instant, in minutes.
 *
 * Read from the platform's own zone database through `Intl` rather than from a
 * bundled copy: ical.js ships no zone data, and a resource whose TZID names a
 * zone it carries no VTIMEZONE for is otherwise unresolvable — which is how a
 * DST-crossing series silently drifts by an hour.
 */
const zoneOffsetMinutes = (timeZone: string, instantMs: number): number => {
	const parts = clockIn(timeZone).formatToParts(new Date(instantMs));
	const field = (type: string): number =>
		Number(parts.find((part) => part.type === type)?.value ?? "0");
	const asUtc = Date.UTC(
		field("year"),
		field("month") - 1,
		field("day"),
		field("hour"),
		field("minute"),
		field("second"),
	);
	return (asUtc - instantMs) / 60_000;
};

/** The zones the platform lists, each under one of its names. */
const LISTED_ZONES = new Set(Intl.supportedValuesOf("timeZone"));

/** A long series asks for the same name at every date, and a refusal is slow. */
let lastRefused = "";

/**
 * Whether a TZID is the name of a zone this platform can be asked about.
 *
 * The platform's list leaves out `UTC` and other names of a zone, such as
 * `Asia/Kolkata` beside `Asia/Calcutta`, so `Intl` is asked for those. It also
 * takes old short names, and reads `BST` as Dhaka and `AST` as Anchorage, so a
 * name without a region stays unknown, except `UTC` and `GMT`. Such a name, a Windows zone name or a
 * typo is a resource to read in the next fallback, never a crashed write.
 */
const isKnownZone = (timeZone: string): boolean => {
	if (timeZone === "UTC" || timeZone === "GMT") return true;
	if (LISTED_ZONES.has(timeZone)) return true;
	if (!timeZone.includes("/") || timeZone === lastRefused) return false;
	try {
		clockIn(timeZone);
		return true;
	} catch {
		lastRefused = timeZone;
		return false;
	}
};

/**
 * The offset a civil wall time carries in a zone. Applied twice because the
 * first lookup asks the zone about the wrong instant — the wall time read as if
 * it were UTC — which lands in the wrong side of a DST transition for wall
 * times within an hour or so of the cutover.
 */
const offsetForCivil = (
	timeZone: string,
	civil: ReturnType<typeof civilOf>,
): number => {
	const asUtc = Date.UTC(
		civil.year,
		civil.month - 1,
		civil.day,
		civil.hour,
		civil.minute,
		civil.second,
	);
	const firstPass = zoneOffsetMinutes(timeZone, asUtc);
	return zoneOffsetMinutes(timeZone, asUtc - firstPass * 60_000);
};

const formatOffset = (offsetMinutes: number): string => {
	const sign = offsetMinutes < 0 ? "-" : "+";
	return `${sign}${pad(Math.trunc(offsetMinutes / 60))}:${pad(offsetMinutes % 60)}`;
};

const formatCivil = (
	civil: ReturnType<typeof civilOf>,
	offsetMinutes: number,
): string =>
	`${pad(civil.year, 4)}-${pad(civil.month)}-${pad(civil.day)}T${pad(civil.hour)}:${pad(civil.minute)}:${pad(civil.second)}${formatOffset(offsetMinutes)}`;

export const toUtcIso = (instantMs: number): string =>
	`${new Date(instantMs).toISOString().slice(0, 19)}Z`;

/** Whether this platform can be asked about a zone by name. */
export const isResolvableZone = (timeZone: string): boolean =>
	isKnownZone(timeZone);

/**
 * The one name this platform has for a zone, or null for one it can't resolve.
 * A zone can go by several: `Asia/Kolkata` is `Asia/Calcutta`, and `GMT` is
 * `UTC`.
 */
export const canonicalZone = (timeZone: string): string | null =>
	isKnownZone(timeZone) ? clockIn(timeZone).resolvedOptions().timeZone : null;

/**
 * The wall-clock fields an instant reads as in a zone, with the offset that
 * zone was at. The zone falls back to UTC when it is one this platform cannot
 * name, which is the same fallback `resolveTime` takes.
 */
export const civilInZone = (
	instantMs: number,
	timeZone: string,
): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	offsetMinutes: number;
} => {
	const zone = isKnownZone(timeZone) ? timeZone : "UTC";
	const offsetMinutes = zoneOffsetMinutes(zone, instantMs);
	const shifted = new Date(instantMs + offsetMinutes * 60_000);
	return {
		year: shifted.getUTCFullYear(),
		month: shifted.getUTCMonth() + 1,
		day: shifted.getUTCDate(),
		hour: shifted.getUTCHours(),
		minute: shifted.getUTCMinutes(),
		second: shifted.getUTCSeconds(),
		offsetMinutes,
	};
};

/**
 * An instant as the wall time it reads as in a zone, carrying that zone's
 * offset — the form a client renders.
 *
 * The store keeps occurrences as UTC instants because only a fixed-width form
 * sorts correctly, and a client that was handed those would have to re-derive
 * the event's own zone to draw it anywhere. This is the other direction, done
 * once on the server: an occurrence of a 09:00 Amsterdam meeting comes back as
 * `09:00+02:00` in summer and `09:00+01:00` in winter rather than as two
 * different times of day.
 */
export const toOffsetIso = (instantMs: number, timeZone: string): string => {
	const civil = civilInZone(instantMs, timeZone);
	return formatCivil(civil, civil.offsetMinutes);
};

/**
 * Resolves one iCalendar time to an instant and to its own wall-clock form.
 *
 * The zone is taken from the value itself when ical.js could bind one — a
 * VTIMEZONE defined in this very resource, or UTC. A floating value, and a
 * value whose TZID has no VTIMEZONE, falls back to `tzidHint` (the property's
 * own TZID parameter) and then to the collection's timezone, so a resource
 * written by a client that assumes the server knows the zone database still
 * lands on the right instant.
 *
 * Which of those happened is reported, never swallowed: a named zone that no
 * fallback could resolve comes back `Ambiguous`, so a caller can say the event
 * may be hours out instead of drawing it in the wrong place in silence.
 */
export const resolveTime = (
	time: ICAL.Time,
	tzidHint: string,
	collectionTimezone: string,
): ResolvedTime => {
	const civil = civilOf(time);

	let offsetMinutes: number;
	let certainty: ResolvedTime["certainty"];
	if (time.zone === ICAL.Timezone.utcTimezone) {
		offsetMinutes = 0;
		certainty = ZoneCertainty.Explicit;
	} else if (time.zone !== ICAL.Timezone.localTimezone) {
		offsetMinutes = time.utcOffset() / 60;
		certainty = ZoneCertainty.Explicit;
	} else {
		const fallback = [tzidHint, collectionTimezone].find(isKnownZone) ?? "UTC";
		offsetMinutes = offsetForCivil(fallback, civil);
		if (tzidHint === "") {
			// No zone was ever named. RFC 5545 floating time, read where the
			// collection lives.
			certainty = ZoneCertainty.Local;
		} else {
			certainty = isKnownZone(tzidHint)
				? ZoneCertainty.Explicit
				: ZoneCertainty.Ambiguous;
		}
	}

	const instantMs =
		Date.UTC(
			civil.year,
			civil.month - 1,
			civil.day,
			civil.hour,
			civil.minute,
			civil.second,
		) -
		offsetMinutes * 60_000;

	return {
		instantMs,
		isoUtc: toUtcIso(instantMs),
		isoOffset: formatCivil(civil, offsetMinutes),
		isDate: time.isDate,
		certainty,
	};
};

/**
 * The zone of a start that names one without defining it, or `""`. ical.js
 * reads such a start as a wall time without a zone, so whatever it holds
 * against it has to be on the same clock.
 */
export const undefinedZoneOf = (component: ICAL.Component): string => {
	const start = component.getFirstPropertyValue("dtstart");
	const tzid = dtStartTzid(component);
	return start instanceof ICAL.Time &&
		!start.isDate &&
		start.zone === ICAL.Timezone.localTimezone &&
		isKnownZone(tzid)
		? tzid
		: "";
};

/** What the clock of a zone shows at a moment, as a time without a zone. */
export const onClockOf = (zone: string, instantMs: number): ICAL.Time =>
	ICAL.Time.fromData({ ...civilInZone(instantMs, zone), isDate: false });

/**
 * Puts the UTC end of a series on the clock of its start, when the resource
 * doesn't define that clock. ical.js holds one against the other as written, so
 * a series ahead of UTC lost its last date and one behind it got one too many.
 */
export const putUntilOnClock = (rule: ICAL.Recur, zone: string): void => {
	if (zone === "" || rule.until?.zone !== ICAL.Timezone.utcTimezone) return;
	rule.until = onClockOf(zone, rule.until.toUnixTime() * 1000);
};

/** The TZID a property was written with, or `""` when it names none. */
export const tzidOf = (property: ICAL.Property | null): string => {
	const tzid = property?.getParameter("tzid");
	return typeof tzid === "string" ? tzid : "";
};

/** What a series counts its hours on. */
export interface SeriesClock {
	start: ICAL.Time;
	tzid: string;
}

/** What the clock of a series shows at a time. A date without a time stays one. */
export const seriesWallTime = (
	time: ICAL.Time,
	tzid: string,
	series: SeriesClock,
	collectionTimezone: string,
): ICAL.Time => {
	const { zone } = series.start;
	if (time.isDate || (time.zone === zone && tzid === series.tzid)) {
		return time.clone();
	}
	const { instantMs } = resolveTime(time, tzid, collectionTimezone);
	if (zone !== ICAL.Timezone.localTimezone) {
		return ICAL.Time.fromJSDate(new Date(instantMs), true).convertToZone(zone);
	}
	const clock = [series.tzid, collectionTimezone].find(isKnownZone) ?? "UTC";
	return onClockOf(clock, instantMs);
};

/**
 * The same moment on the clock of a series. In UTC when that clock can't say
 * which moment is meant, as in the hour it shows twice.
 */
export const onSeriesClock = (
	time: ICAL.Time,
	tzid: string,
	series: SeriesClock,
	collectionTimezone: string,
): ICAL.Time => {
	const { instantMs } = resolveTime(time, tzid, collectionTimezone);
	const shown = seriesWallTime(time, tzid, series, collectionTimezone);
	return resolveTime(shown, series.tzid, collectionTimezone).instantMs ===
		instantMs
		? shown
		: ICAL.Time.fromJSDate(new Date(instantMs), true);
};

/**
 * A moment as a property, on the clock of a zone that this platform knows. In UTC
 * when that clock shows the time twice and means the other one, unless the
 * property `recurs`: it then follows the clock of its series.
 */
export const momentProperty = (
	name: string,
	instantMs: number,
	timeZone: string,
	recurs: boolean,
): ICAL.Property => {
	const property = new ICAL.Property(name);
	if (timeZone !== "UTC") {
		const time = onClockOf(timeZone, instantMs);
		if (recurs || resolveTime(time, timeZone, "").instantMs === instantMs) {
			property.setValue(time);
			property.setParameter("tzid", timeZone);
			return property;
		}
	}
	property.setValue(ICAL.Time.fromJSDate(new Date(instantMs), true));
	return property;
};

/** The zone a component's DTSTART was written in. */
export const dtStartTzid = (component: ICAL.Component): string =>
	tzidOf(component.getFirstProperty("dtstart"));

/**
 * The zone a component's end was written in. DTEND carries its own TZID and
 * need not match DTSTART's, so an end read with the start's zone silently
 * changes the event's length. Only a stated DTEND has a zone of its own: an end
 * derived from a duration is already in the start's zone.
 */
export const dtEndTzid = (component: ICAL.Component): string =>
	component.hasProperty("dtend")
		? tzidOf(component.getFirstProperty("dtend"))
		: dtStartTzid(component);

/**
 * How long an event lasts. ical.js subtracts the clocks as written when the
 * resource doesn't define the zone of the start, which is wrong for an end in
 * another zone.
 */
export const durationOf = (component: ICAL.Component): ICAL.Duration => {
	const event = new ICAL.Event(component);
	const zone = undefinedZoneOf(component);
	const endZone = dtEndTzid(component);
	if (zone === "" || endZone === zone) return event.duration;
	const end = resolveTime(event.endDate, endZone, "");
	if (end.certainty !== ZoneCertainty.Explicit) return event.duration;
	return onClockOf(zone, end.instantMs).subtractDateTz(event.startDate);
};
