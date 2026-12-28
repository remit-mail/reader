import type { DayOfWeek, Recurrence } from "./types.js";
import { addDays, daysBetween } from "./zones.js";

const DAYS: DayOfWeek[] = [
	"sunday",
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
];
const INDEXES = ["first", "second", "third", "fourth", "last"];

/** After this many days without a date, a series has no more. */
const LONGEST_GAP_DAYS = 40 * 366;

const weekdayOf = (date: string) =>
	DAYS[new Date(date).getUTCDay()] as DayOfWeek;

const partsOf = (date: string) =>
	date.split("-").map(Number) as [number, number, number];

const isOnPattern = ({ pattern, range }: Recurrence, date: string): boolean => {
	const { type, interval, daysOfWeek = [] } = pattern;
	const { startDate } = range;
	if (type === "daily") return daysBetween(startDate, date) % interval === 0;
	if (type === "weekly") {
		const first = DAYS.indexOf(pattern.firstDayOfWeek ?? "sunday");
		const weekOf = (one: string) =>
			addDays(one, -((DAYS.indexOf(weekdayOf(one)) - first + 7) % 7));
		const weeks = daysBetween(weekOf(startDate), weekOf(date)) / 7;
		return weeks % interval === 0 && daysOfWeek.includes(weekdayOf(date));
	}
	const [startYear, startMonth] = partsOf(startDate);
	const [year, month, day] = partsOf(date);
	const units = type.endsWith("Yearly")
		? year - startYear
		: (year - startYear) * 12 + month - startMonth;
	if (units % interval !== 0) return false;
	if (type.endsWith("Yearly") && month !== pattern.month) return false;
	const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
	if (type.startsWith("absolute")) {
		return day === Math.min(pattern.dayOfMonth ?? 0, daysInMonth);
	}
	const fitting = Array.from({ length: daysInMonth }, (_, index) =>
		addDays(`${date.slice(0, 8)}01`, index),
	).filter((one) => daysOfWeek.includes(weekdayOf(one)));
	const { index = "first" } = pattern;
	return date === fitting.at(index === "last" ? -1 : INDEXES.indexOf(index));
};

/** The days of a series, in order. One without an end never stops. */
export function* datesOf(recurrence: Recurrence): Generator<string> {
	const {
		type,
		startDate,
		endDate = "",
		numberOfOccurrences = 0,
	} = recurrence.range;
	let count = 0;
	let last = startDate;
	for (let date = startDate; ; date = addDays(date, 1)) {
		if (type === "endDate" && date > endDate) return;
		if (type === "numbered" && count === numberOfOccurrences) return;
		if (daysBetween(last, date) > LONGEST_GAP_DAYS) return;
		if (!isOnPattern(recurrence, date)) continue;
		count += 1;
		last = date;
		yield date;
	}
}
