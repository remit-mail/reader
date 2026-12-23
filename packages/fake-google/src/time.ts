import type { EventTime } from "./types.js";

const HAS_OFFSET = /(?:Z|[+-]\d\d:?\d\d)$/i;

/** The clock on the wall in a zone, as `2026-03-01T10:00:00`. */
export const wallTime = (instant: number, zone: string): string => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(instant)
			.map(({ type, value }) => [type, value]),
	);
	return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
};

const offsetAt = (instant: number, zone: string) =>
	Date.parse(`${wallTime(instant, zone)}Z`) - Math.floor(instant / 1000) * 1000;

export const instantOf = (dateTime: string, zone: string): number => {
	if (HAS_OFFSET.test(dateTime)) return Date.parse(dateTime);
	const asUtc = Date.parse(`${dateTime}Z`);
	const guess = asUtc - offsetAt(asUtc, zone);
	return asUtc - offsetAt(guess, zone);
};

/** An instant as Google writes it, with the offset of the zone. */
export const withOffset = (instant: number, zone: string): string => {
	const minutes = offsetAt(instant, zone) / 60_000;
	const two = (value: number) => String(Math.trunc(value)).padStart(2, "0");
	const size = Math.abs(minutes);
	const offset =
		minutes === 0
			? "Z"
			: `${minutes < 0 ? "-" : "+"}${two(size / 60)}:${two(size % 60)}`;
	return `${wallTime(instant, zone)}${offset}`;
};

/** An event time as a number that orders and compares, days as UTC days. */
export const millisOf = (time: EventTime): number =>
	Date.parse(time.date ?? time.dateTime ?? "");

const compact = (iso: string) => iso.replace(/[-:]|\.\d+/g, "");

/** `20260301` for a day, `20260301T090000Z` for a time. */
export const stampOf = (time: EventTime): string =>
	time.date
		? compact(time.date)
		: compact(new Date(millisOf(time)).toISOString());

export const shift = (
	time: EventTime,
	millis: number,
	zone: string,
): EventTime =>
	time.date
		? { date: new Date(millisOf(time) + millis).toISOString().slice(0, 10) }
		: { ...time, dateTime: withOffset(millisOf(time) + millis, zone) };
