import { offsetAt, wallTime } from "@remit/fake-provider";
import type { EventTime } from "./types.js";

export { instantOf, wallTime } from "@remit/fake-provider";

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
