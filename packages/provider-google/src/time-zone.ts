import ICAL from "ical.js";

/**
 * The definitions follow the clock from 1970 through this year. Before that
 * they have the offset of 1970, and after it the last rule goes on.
 */
const LAST_YEAR = 2037;

/** Before any event. */
const FIRST_DAY = new Date("1601-01-01T00:00:00Z");

const WEEK = 7 * 86_400;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

const clocks = new Map<string, Intl.DateTimeFormat>();

const clockIn = (zone: string): Intl.DateTimeFormat => {
	const clock =
		clocks.get(zone) ??
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			timeZoneName: "longOffset",
		});
	clocks.set(zone, clock);
	return clock;
};

/** How far a zone is ahead of UTC at a moment. Throws at a zone the platform doesn't know. */
const offsetAt = (zone: string, epochSeconds: number): number => {
	const offset = clockIn(zone)
		.formatToParts(epochSeconds * 1000)
		.find(({ type }) => type === "timeZoneName")?.value;
	const match = /([+-])(\d\d):(\d\d)(?::(\d\d))?/.exec(offset ?? "");
	if (!match) return 0;
	const [, sign, hours, minutes, seconds = 0] = match;
	const size = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
	return sign === "-" ? -size : size;
};

/** The clock on the wall as if it were UTC, which makes it a number to count with. */
export const wallSeconds = (zone: string, epochSeconds: number): number =>
	epochSeconds + offsetAt(zone, epochSeconds);

/** Whether the clock shows this moment's time twice, because it was put back. */
export const showsTwice = (zone: string, epochSeconds: number): boolean => {
	const wall = wallSeconds(zone, epochSeconds);
	return [-86_400, 86_400].some((aside) => {
		const other = wall - offsetAt(zone, epochSeconds + aside);
		return other !== epochSeconds && wallSeconds(zone, other) === wall;
	});
};

/** A moment the clock is put forward or back. */
interface ClockChange {
	from: number;
	to: number;
	/** What the clock showed right then, before it changed. */
	wall: Date;
}

const clockChanges = (zone: string): ClockChange[] => {
	const changes: ClockChange[] = [];
	const end = Date.UTC(LAST_YEAR + 1, 0) / 1000;
	let from = offsetAt(zone, 0);
	for (let week = WEEK; week < end; week += WEEK) {
		const to = offsetAt(zone, week);
		if (to === from) continue;
		let before = week - WEEK;
		let after = week;
		while (after - before > 1) {
			const middle = Math.floor((before + after) / 2);
			if (offsetAt(zone, middle) === from) before = middle;
			else after = middle;
		}
		changes.push({ from, to, wall: new Date((after + from) * 1000) });
		from = to;
	}
	return changes;
};

/** Changes that one yearly rule describes, such as "the last Sunday of March". */
interface Run {
	changes: ClockChange[];
	/** Which of its weekdays in the month it can be: `3` the third, `-1` the last. */
	places: number[];
}

const placesOf = (wall: Date): number[] => {
	const day = wall.getUTCDate();
	const days = new Date(
		Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0),
	).getUTCDate();
	return [Math.ceil(day / 7), ...(day + 7 > days ? [-1] : [])];
};

const runsOf = (changes: ClockChange[]): Run[] => {
	const runs: Run[] = [];
	const latest = new Map<string, Run>();
	for (const change of changes) {
		const { from, to, wall } = change;
		const key = [
			from,
			to,
			wall.getUTCMonth(),
			wall.getUTCDay(),
			wall.toISOString().slice(11),
		].join();
		const run = latest.get(key);
		const places = placesOf(wall).filter(
			(place) => !run || run.places.includes(place),
		);
		if (
			run &&
			places.length > 0 &&
			run.changes.at(-1)?.wall.getUTCFullYear() === wall.getUTCFullYear() - 1
		) {
			run.changes.push(change);
			run.places = places;
			continue;
		}
		const next = { changes: [change], places: placesOf(wall) };
		latest.set(key, next);
		runs.push(next);
	}
	return runs;
};

const two = (value: number): string => String(value).padStart(2, "0");

const offsetText = (offset: number): string => {
	const size = Math.abs(offset);
	const seconds = size % 60;
	return `${offset < 0 ? "-" : "+"}${two(Math.floor(size / 3600))}${two(Math.floor(size / 60) % 60)}${seconds ? two(seconds) : ""}`;
};

const compact = (date: Date): string =>
	date.toISOString().slice(0, 19).replace(/[-:]/g, "");

const ruleOf = ({ changes, places }: Run, first: ClockChange): string => {
	const last = changes.at(-1) ?? first;
	const day = WEEKDAYS[first.wall.getUTCDay()];
	const goesOn = last.wall.getUTCFullYear() === LAST_YEAR && changes.length > 2;
	const until = compact(new Date(last.wall.getTime() - last.from * 1000));
	return `RRULE:FREQ=YEARLY;BYMONTH=${first.wall.getUTCMonth() + 1};BYDAY=${places.at(-1)}${day}${goesOn ? "" : `;UNTIL=${until}Z`}`;
};

const observance = (
	{ from, to, wall }: ClockChange,
	rule: string[],
): string[] => {
	const kind = to > from ? "DAYLIGHT" : "STANDARD";
	return [
		`BEGIN:${kind}`,
		`TZOFFSETFROM:${offsetText(from)}`,
		`TZOFFSETTO:${offsetText(to)}`,
		`DTSTART:${compact(wall)}`,
		...rule,
		`END:${kind}`,
	];
};

const definitions = new Map<string, string>();

const define = (zone: string): string => {
	const start = offsetAt(zone, 0);
	return [
		"BEGIN:VTIMEZONE",
		`TZID:${zone}`,
		...observance({ from: start, to: start, wall: FIRST_DAY }, []),
		...runsOf(clockChanges(zone)).flatMap((run) => {
			const [change] = run.changes;
			if (!change) return [];
			return observance(
				change,
				run.changes.length > 1 ? [ruleOf(run, change)] : [],
			);
		}),
		"END:VTIMEZONE",
	].join("\r\n");
};

/**
 * What a zone's clock does, as iCalendar has it.
 *
 * Every event names its zone in full, because a reader without the definition
 * ends a series a day early and doesn't know a name like `Asia/Kolkata`. The
 * text is the same for each event: the calendar feed keeps one definition per
 * name.
 */
export const timeZoneDefinition = (zone: string): ICAL.Component => {
	const text = definitions.get(zone) ?? define(zone);
	definitions.set(zone, text);
	return new ICAL.Component(ICAL.parse(text));
};
