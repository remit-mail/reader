import ICAL from "ical.js";
import { instantOf, wallTime, withOffset } from "./time.js";
import type { EventTime } from "./types.js";

const LINE = /^(RRULE|RDATE|EXDATE)([;:].+)$/;
const COMPACT = /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)/g;

/** Rewrites every time in a line to the clock of the series, which is what a rule counts in. */
const inZone = (line: string, zone: string): string => {
	const from = line.match(/;TZID=([^:;]+)/)?.[1] ?? zone;
	return line
		.replace(/;TZID=[^:;]+/, "")
		.replace(COMPACT, (_, y, mo, d, h, mi, s, utc) =>
			wallTime(
				instantOf(`${y}-${mo}-${d}T${h}:${mi}:${s}${utc}`, from),
				zone,
			).replace(/[-:]/g, ""),
		);
};

/** The start of every date of a series, in order. A series without an end never stops. */
export function* datesOf(
	start: EventTime,
	recurrence: string[],
	calendarZone: string,
): Generator<EventTime> {
	const zone = start.timeZone ?? calendarZone;
	const first = start.date
		? `DTSTART;VALUE=DATE:${start.date.replaceAll("-", "")}`
		: `DTSTART:${wallTime(Date.parse(start.dateTime ?? ""), zone).replace(/[-:]/g, "")}`;
	const lines = recurrence.map((line) => {
		if (!LINE.test(line)) throw new Error(`not a recurrence line: ${line}`);
		return inZone(line, zone);
	});
	const event = new ICAL.Event(
		new ICAL.Component(
			ICAL.parse(["BEGIN:VEVENT", first, ...lines, "END:VEVENT"].join("\r\n")),
		),
	);
	const iterator = event.iterator();
	for (let next = iterator.next(); next; next = iterator.next()) {
		const wall = next.toString();
		yield start.date
			? { date: wall }
			: {
					dateTime: withOffset(instantOf(wall, zone), calendarZone),
					timeZone: zone,
				};
	}
}
