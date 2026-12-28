import { notCovered } from "./errors.js";
import type { Recurrence } from "./types.js";
import { addDays } from "./zones.js";

/** The days of a series, in order. One without an end never stops. */
export function* datesOf({ pattern, range }: Recurrence): Generator<string> {
	const { type, startDate, endDate = "", numberOfOccurrences = 0 } = range;
	if (pattern.type !== "daily") throw notCovered(`${pattern.type} series`);
	let date = startDate;
	for (let count = 0; ; count += 1) {
		if (type === "endDate" && date > endDate) return;
		if (type === "numbered" && count === numberOfOccurrences) return;
		yield date;
		date = addDays(date, pattern.interval);
	}
}
