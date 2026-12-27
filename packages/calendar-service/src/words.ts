import ICAL from "ical.js";
import { datesOf } from "./expand.js";
import { type ParsedCalendar, parseReply } from "./parse.js";
import {
	canonicalZone,
	dtEndTzid,
	dtStartTzid,
	resolveTime,
	seriesWallTime,
} from "./time.js";
import { refusing } from "./work.js";

const UNITS: Record<string, string> = {
	DAILY: "day",
	WEEKLY: "week",
	MONTHLY: "month",
	YEARLY: "year",
};
const DAYS: Record<string, string> = {
	MO: "Monday",
	TU: "Tuesday",
	WE: "Wednesday",
	TH: "Thursday",
	FR: "Friday",
	SA: "Saturday",
	SU: "Sunday",
};
const PLACES: Record<string, string> = {
	"1": "first",
	"2": "second",
	"3": "third",
	"4": "fourth",
	"5": "fifth",
	"-1": "last",
};

const inWords = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
	new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options });
const DAY = inWords({ dateStyle: "full" });
const DAY_AND_TIME = inWords({ dateStyle: "full", timeStyle: "short" });
const MONTH = inWords({ month: "long" });
const LIST = new Intl.ListFormat("en-GB");

const listed = (words: readonly (string | undefined)[]): string | undefined =>
	words.every((word) => word !== undefined) ? LIST.format(words) : undefined;

/** "2WE" as "second Wednesday". */
const dayOfMonth = (picked: string): string | undefined => {
	const [, place = "", day = ""] = /^\+?(-?\d+)(\D+)$/.exec(picked) ?? [];
	return PLACES[place] && DAYS[day] && `${PLACES[place]} ${DAYS[day]}`;
};

/**
 * A rule in the sentences of the app, also with an interval or several days.
 * Undefined for any other rule.
 */
const ruleInWords = (
	{ freq, interval, parts }: ICAL.Recur,
	start: ICAL.Time,
): string | undefined => {
	const every =
		interval === 1
			? `Every ${UNITS[freq]}`
			: `Every ${interval} ${UNITS[freq]}s`;
	const {
		BYDAY = [ICAL.Recur.numericDayToIcalDay(start.dayOfWeek())],
		BYMONTHDAY = [start.day],
		BYMONTH = [start.month],
	} = parts;
	const dates = listed(
		BYMONTHDAY.map((day) => (day > 0 ? String(day) : undefined)),
	);
	switch ([freq, ...Object.keys(parts).sort()].join(" ")) {
		case "DAILY":
			return every;
		case "WEEKLY":
		case "WEEKLY BYDAY": {
			if (interval === 1 && BYDAY.join() === "MO,TU,WE,TH,FR") {
				return "Every weekday";
			}
			const names = listed(BYDAY.map((day) => DAYS[day]));
			return names && `${every} on ${names}`;
		}
		case "MONTHLY":
		case "MONTHLY BYMONTHDAY":
			return dates && `${every} on day ${dates}`;
		case "MONTHLY BYDAY": {
			const days = listed(BYDAY.map(dayOfMonth));
			return days && `${every} on the ${days}`;
		}
		case "YEARLY":
		case "YEARLY BYMONTH":
		case "YEARLY BYMONTH BYMONTHDAY":
			return dates && BYMONTH.length === 1
				? `${every} on ${dates} ${MONTH.format(Date.UTC(2026, BYMONTH[0] - 1))}`
				: undefined;
		default:
			return undefined;
	}
};

/** Work that stays for the rest of the text when a series has too many dates. */
const WORK_AFTER_DATES = 50_000;

/**
 * The first and the last date that take place. The last one is missing for a
 * series without an end, and for one that takes too much work to follow.
 */
const shownDates = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
	ends: boolean,
): { first?: ICAL.Time; last?: ICAL.Time } => {
	let first: ICAL.Time | undefined;
	let last: ICAL.Time | undefined;
	for (const { time, removed } of datesOf(calendar, collectionTimezone)) {
		if (first && (!ends || calendar.work.left < WORK_AFTER_DATES)) {
			return { first };
		}
		calendar.work.spend(20);
		if (removed) continue;
		first ??= time;
		last = time;
	}
	return { first, last };
};

/** What the clock shows at a time, for a formatter that is set to UTC. */
const shownAt = (time: ICAL.Time): number =>
	Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute);

/** For a series without summer or winter time, because it can have dates in both. */
const zoneInWords = (
	time: ICAL.Time,
	tzid: string,
	collectionTimezone: string,
	isSeries: boolean,
): string => {
	const written = tzid || collectionTimezone;
	const zone =
		time.zone === ICAL.Timezone.utcTimezone ? "UTC" : canonicalZone(written);
	if (zone === null) return written;
	const { instantMs } = resolveTime(time, tzid, collectionTimezone);
	const timeZoneName = isSeries ? "longGeneric" : "long";
	const name = inWords({ timeZone: zone, timeZoneName })
		.formatToParts(instantMs)
		.find(({ type }) => type === "timeZoneName");
	return name?.value ?? zone;
};

const textOf = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): string => {
	const { master, overrides } = calendar;
	const { startDate, endDate } = new ICAL.Event(master);
	const tzid = dtStartTzid(master);
	// An answer to one date carries that date alone, also when it has a rule.
	const isSeries =
		!master.hasProperty("recurrence-id") &&
		(master.hasProperty("rrule") || master.hasProperty("rdate"));
	const rules = master
		.getAllProperties("rrule")
		.map((property) => property.getFirstValue())
		.filter((rule) => rule instanceof ICAL.Recur);
	const ends = rules.every((rule) => rule.isFinite());
	const { first, last } = isSeries
		? shownDates(calendar, collectionTimezone, ends)
		: { first: startDate };
	if (!first) return overrides.length === 0 ? "No dates are left.\n" : "";

	const endOnClock = seriesWallTime(
		endDate,
		dtEndTzid(master),
		{ start: startDate, tzid },
		collectionTimezone,
	);
	const end = first.clone();
	end.addDuration(endOnClock.subtractDate(startDate));
	const from = shownAt(first);
	const [when, zone] = first.isDate
		? // The end of whole days is the day after them.
			[
				DAY.formatRange(from, Math.max(from, shownAt(end) - 86_400_000)),
				"all day",
			]
		: [
				DAY_AND_TIME.formatRange(from, shownAt(end)),
				zoneInWords(first, tzid, collectionTimezone, isSeries),
			];
	const lines = [`When: ${when}${zone && `, ${zone}`}`];

	if (isSeries) {
		const [rule, ...others] = rules;
		const repeats =
			rule && others.length === 0 ? ruleInWords(rule, startDate) : undefined;
		const lastDate = last
			? DAY.format(shownAt(last))
			: "in the calendar part of this mail";
		lines.push(
			`Repeats: ${repeats ?? "On the dates in the calendar part of this mail"}`,
			`Last date: ${ends ? lastDate : "none"}`,
		);
	}
	if (
		overrides.length > 0 ||
		master.hasProperty("exdate") ||
		master.hasProperty("rdate")
	) {
		lines.push("Some dates can be different or left out.");
	}
	return `${lines.join("\n")}\n`;
};

/**
 * When the event of a message is, on the clock it was made on, and how it
 * repeats: the text for a mail program that doesn't show the calendar part.
 *
 * Empty for an event that can't be read or takes too much work. The calendar
 * part says it all, so the mail and the save go on without the text.
 */
export const whenInWords = async (
	icalData: string,
	collectionTimezone: string,
): Promise<string> => {
	const text = await refusing(async () => {
		const read = await parseReply(icalData);
		return read.ok
			? { ok: true, value: textOf(read.value, collectionTimezone) }
			: read;
	});
	return text.ok ? text.value : "";
};
