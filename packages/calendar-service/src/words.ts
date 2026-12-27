import ICAL from "ical.js";
import { datesOf } from "./expand.js";
import { type ParsedCalendar, parseReply } from "./parse.js";
import { canonicalZone, dtStartTzid, durationOf, resolveTime } from "./time.js";
import { EventRefused } from "./work.js";

const UNITS: Record<string, string> = {
	DAILY: "day",
	WEEKLY: "week",
	MONTHLY: "month",
	YEARLY: "year",
};
const WEEKDAYS = "MO,TU,WE,TH,FR";
const DAYS: Record<string, string> = {
	MO: "Monday",
	TU: "Tuesday",
	WE: "Wednesday",
	TH: "Thursday",
	FR: "Friday",
	SA: "Saturday",
	SU: "Sunday",
	[WEEKDAYS]: "weekday",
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
 * A common rule, in the sentences the app has for the rules it offers.
 * Undefined for any other.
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
		BYSETPOS,
	} = parts;
	const months = listed(
		BYMONTH.map((month) => MONTH.format(Date.UTC(2026, month - 1))),
	);
	const days = listed(
		(BYSETPOS ? [`${BYSETPOS}${BYDAY}`] : BYDAY).map(dayOfMonth),
	);
	switch ([freq, ...Object.keys(parts).sort()].join(" ")) {
		case "DAILY":
			return every;
		case "WEEKLY":
		case "WEEKLY BYDAY": {
			if (interval === 1 && BYDAY.join() === WEEKDAYS) return "Every weekday";
			const names = listed(BYDAY.map((day) => DAYS[day]));
			return names && `${every} on ${names}`;
		}
		case "MONTHLY":
		case "MONTHLY BYMONTHDAY":
			if (BYMONTHDAY.join() === "-1") return `${every} on the last day`;
			if (BYMONTHDAY.some((day) => day < 0)) return undefined;
			return `${every} on day ${listed(BYMONTHDAY.map(String))}`;
		case "MONTHLY BYDAY":
		case "MONTHLY BYDAY BYSETPOS":
			return days && `${every} on the ${days}`;
		case "YEARLY":
		case "YEARLY BYMONTH":
		case "YEARLY BYMONTH BYMONTHDAY":
			if (BYMONTHDAY.some((day) => day < 0)) return undefined;
			return `${every} on ${listed(BYMONTHDAY.map(String))} ${months}`;
		case "YEARLY BYDAY BYMONTH":
		case "YEARLY BYDAY BYMONTH BYSETPOS":
			return days && `${every} on the ${days} of ${months}`;
		default:
			return undefined;
	}
};

const firstShown = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): ICAL.Time | undefined => {
	for (const { time, removed } of datesOf(calendar, collectionTimezone)) {
		if (!removed) return time;
	}
	return undefined;
};

/**
 * Undefined for a series that takes more work than an event may cost: its mail
 * has to go out too. Nothing can be read from the event after that.
 */
const lastShown = (
	calendar: ParsedCalendar,
	collectionTimezone: string,
): ICAL.Time | undefined => {
	let last: ICAL.Time | undefined;
	try {
		for (const { time, removed } of datesOf(calendar, collectionTimezone)) {
			calendar.work.spend(20);
			if (!removed) last = time;
		}
	} catch (error) {
		if (!(error instanceof EventRefused)) throw error;
		return undefined;
	}
	return last;
};

/** What the clock shows at a time, for a formatter that is set to UTC. */
const shownAt = (time: ICAL.Time): number =>
	Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute);

const zoneInWords = (
	time: ICAL.Time,
	tzid: string,
	collectionTimezone: string,
): string => {
	const written = tzid || collectionTimezone;
	const zone =
		time.zone === ICAL.Timezone.utcTimezone ? "UTC" : canonicalZone(written);
	if (zone === null) return written;
	const { instantMs } = resolveTime(time, tzid, collectionTimezone);
	const name = inWords({ timeZone: zone, timeZoneName: "long" })
		.formatToParts(instantMs)
		.find(({ type }) => type === "timeZoneName");
	return name?.value ?? zone;
};

/**
 * When the event of a message is, on the clock it was made on, and how it
 * repeats: the text for a mail program that doesn't show the calendar part.
 */
export const whenInWords = async (
	icalData: string,
	collectionTimezone: string,
): Promise<string> => {
	const read = await parseReply(icalData);
	if (!read.ok) {
		throw new Error(
			`a message this server wrote no longer parses: ${read.error.message}`,
		);
	}
	const { master, overrides } = read.value;
	const { startDate } = new ICAL.Event(master);
	const first = firstShown(read.value, collectionTimezone) ?? startDate;
	const end = first.clone();
	end.addDuration(durationOf(master));

	const from = shownAt(first);
	const when = first.isDate
		? // The end of whole days is the day after them.
			`${DAY.formatRange(from, Math.max(from, shownAt(end) - 86_400_000))}, all day`
		: `${DAY_AND_TIME.formatRange(from, shownAt(end))}, ${zoneInWords(first, dtStartTzid(master), collectionTimezone)}`;
	const lines = [`When: ${when}`];

	const rules = master
		.getAllProperties("rrule")
		.map((property) => property.getFirstValue())
		.filter((rule) => rule instanceof ICAL.Recur);
	if (rules.length > 0 || master.hasProperty("rdate")) {
		const [rule, ...others] = rules;
		const repeats =
			rule && others.length === 0 ? ruleInWords(rule, startDate) : undefined;
		lines.push(
			`Repeats: ${repeats ?? "On the dates in the calendar part of this mail"}`,
		);
		if (rules.every((one) => one.isFinite())) {
			const last = lastShown(read.value, collectionTimezone);
			lines.push(
				`Last date: ${last ? DAY.format(shownAt(last)) : "too far ahead to say"}`,
			);
		} else {
			lines.push("Last date: none");
		}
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
