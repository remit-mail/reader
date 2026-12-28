import { civilInZone, resolveTime } from "@remit/calendar-service";
import ICAL from "ical.js";
import type { MicrosoftRecurrence } from "./event.js";
import { Refusal } from "./refusal.js";
import { microsoftZoneOf } from "./zones.js";

type Pattern = MicrosoftRecurrence["pattern"];

/** Both in the order that ical.js counts days in. */
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const DAY_NAMES = [
	"sunday",
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
];

const POSITIONS = new Map([
	["first", 1],
	["second", 2],
	["third", 3],
	["fourth", 4],
	["last", -1],
]);

/** The start of a series on its own clock. */
export interface SeriesStart {
	time: ICAL.Time;
	/** Empty for whole days. */
	zone: string;
}

const pad = (value: number): string => String(value).padStart(2, "0");

export const dayOf = ({
	year,
	month,
	day,
}: {
	year: number;
	month: number;
	day: number;
}): string => `${year}-${pad(month)}-${pad(day)}`;

const codeOf = (name: string): string => {
	const code = DAYS[DAY_NAMES.indexOf(name)];
	if (!code) throw new Error(`no such day: ${name}`);
	return code;
};

/**
 * The day after which a month can end. Microsoft moves a date to the last day of
 * a month that is shorter, and iCalendar leaves such a month out:
 * https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcical/7d3e3646-9f9b-4665-aca7-7f9260b74424
 * Every month on the 29th or 30th, only February is shorter. ical.js has no rule
 * for that: it doesn't count BYSETPOS over BYMONTHDAY. Remit leaves that date out.
 */
const lastDayOf = (month = 0): number => (month === 2 ? 29 : 31);

const ruleParts = (pattern: Pattern): string[] => {
	const { type, daysOfWeek = [], dayOfMonth = 0, month, index } = pattern;
	const days = daysOfWeek.map(codeOf);
	const position = POSITIONS.get(index ?? "first");
	const onDayOfMonth = `BYMONTHDAY=${dayOfMonth === lastDayOf(month) ? -1 : dayOfMonth}`;
	const onWeekday =
		days.length === 1
			? [`BYDAY=${position}${days}`]
			: [`BYDAY=${days}`, `BYSETPOS=${position}`];
	switch (type) {
		case "daily":
			return ["FREQ=DAILY"];
		case "weekly":
			return [
				"FREQ=WEEKLY",
				`BYDAY=${days}`,
				`WKST=${codeOf(pattern.firstDayOfWeek ?? "sunday")}`,
			];
		case "absoluteMonthly":
			return ["FREQ=MONTHLY", onDayOfMonth];
		case "relativeMonthly":
			return ["FREQ=MONTHLY", ...onWeekday];
		case "absoluteYearly":
			return ["FREQ=YEARLY", `BYMONTH=${month}`, onDayOfMonth];
		case "relativeYearly":
			return ["FREQ=YEARLY", `BYMONTH=${month}`, ...onWeekday];
		default:
			throw new Error(`no such pattern: ${type}`);
	}
};

/** How Microsoft repeats an event, as iCalendar's rule. */
export const ruleOf = (
	{ pattern, range }: MicrosoftRecurrence,
	{ time, zone }: SeriesStart,
): ICAL.Recur => {
	const rule = ICAL.Recur.fromString(
		[...ruleParts(pattern), `INTERVAL=${pattern.interval}`].join(";"),
	);
	if (range.type === "numbered") rule.count = range.numberOfOccurrences ?? null;
	if (range.type === "endDate") {
		const last = ICAL.Time.fromDateString(range.endDate ?? "");
		if (!time.isDate) {
			last.isDate = false;
			last.hour = time.hour;
			last.minute = time.minute;
			last.second = time.second;
		}
		rule.until = time.isDate
			? last
			: ICAL.Time.fromJSDate(
					new Date(resolveTime(last, zone, "").instantMs),
					true,
				);
	}
	return rule;
};

const cannot = (how: string) =>
	new Refusal(`Microsoft can't repeat an event ${how}.`);

const patternOf = (rule: ICAL.Recur, start: ICAL.Time): Pattern => {
	const { freq, interval, wkst } = rule;
	const {
		BYDAY = [],
		BYMONTHDAY = [],
		BYMONTH = [],
		BYSETPOS = [],
		...others
	} = rule.parts as Record<string, (string | number)[] | undefined>;
	const [other] = Object.keys(others);
	if (other) throw cannot(`with ${other}`);
	if (BYMONTHDAY.length > 1) throw cannot("on several days of the month");
	if (BYMONTH.length > 1) throw cannot("in several months of the year");
	if (BYSETPOS.length > 1) throw cannot("on several weekdays of the month");

	const days = BYDAY.map(String);
	const names = days
		.map((day) => DAYS.indexOf(day.slice(-2)))
		.sort()
		.map((day) => String(DAY_NAMES[day]));
	const isPlain = days.every((day) => day.length === 2);
	const ofMonth = [...BYMONTHDAY, ...BYMONTH, ...BYSETPOS].length > 0;

	if (freq === "DAILY" && days.length === 0 && !ofMonth) {
		return { type: "daily", interval };
	}
	const isWeekly = freq === "WEEKLY" || (freq === "DAILY" && interval === 1);
	if (isWeekly && isPlain && !ofMonth) {
		const onStart = String(DAY_NAMES[start.dayOfWeek() - 1]);
		return {
			type: "weekly",
			interval,
			daysOfWeek: names.length > 0 ? names : [onStart],
			firstDayOfWeek: DAY_NAMES[wkst - 1],
		};
	}

	const isYearly = freq === "YEARLY";
	const isSimple = BYDAY.length + BYMONTHDAY.length + BYMONTH.length === 0;
	const fits = isYearly
		? BYMONTH.length === 1 || isSimple
		: freq === "MONTHLY" && BYMONTH.length === 0;
	if (!fits) throw cannot("this way");
	const month = isYearly ? Number(BYMONTH[0] ?? start.month) : undefined;
	const kind = isYearly ? "Yearly" : "Monthly";
	const shared = { interval, ...(month && { month }) };
	if (days.length === 0 && BYSETPOS.length === 0) {
		const day = Number(BYMONTHDAY[0] ?? start.day);
		if (day < -1) throw cannot("counting back from the end of the month");
		const dayOfMonth = day === -1 ? lastDayOf(month) : day;
		return { type: `absolute${kind}`, ...shared, dayOfMonth };
	}
	const position = isPlain
		? BYSETPOS[0]
		: days.length === 1 && BYSETPOS.length === 0 && days[0]?.slice(0, -2);
	const [index] =
		[...POSITIONS].find(([, one]) => one === Number(position || 0)) ?? [];
	if (!index || days.length === 0 || BYMONTHDAY.length > 0) {
		throw cannot("on these weekdays of the month");
	}
	return { type: `relative${kind}`, ...shared, daysOfWeek: names, index };
};

/** The last day that a date can be on. */
const lastDateOf = (until: ICAL.Time, { time, zone }: SeriesStart): string => {
	if (until.isDate || time.isDate) return dayOf(until);
	const last = civilInZone(resolveTime(until, zone, "").instantMs, zone);
	const clock = ({ hour, minute, second }: typeof last | ICAL.Time) =>
		(hour * 60 + minute) * 60 + second;
	// On that day the date would come too late.
	const day = clock(last) < clock(time) ? last.day - 1 : last.day;
	return new Date(Date.UTC(last.year, last.month - 1, day))
		.toISOString()
		.slice(0, 10);
};

/**
 * A rule as Microsoft's pattern and range. Throws a `Refusal` at a rule that
 * Microsoft can't hold: it has one pattern and one end for a series.
 */
export const recurrenceOf = (
	rule: ICAL.Recur,
	start: SeriesStart,
): MicrosoftRecurrence => ({
	pattern: patternOf(rule, start.time),
	range: {
		startDate: dayOf(start.time),
		recurrenceTimeZone: microsoftZoneOf(start.zone || "UTC"),
		...(rule.until
			? { type: "endDate", endDate: lastDateOf(rule.until, start) }
			: rule.count
				? { type: "numbered", numberOfOccurrences: rule.count }
				: { type: "noEnd" }),
	},
});
