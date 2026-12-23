import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { isResolvableZone, PlatformTimezone } from "./time.js";

/**
 * What working one event out may cost, a few seconds at most. A step of a
 * recurrence rule costs 5 and 1 for each value it lists, and an occurrence 30
 * and 1 for each character of its title, so a daily event spends about 50 000
 * on the two years that are stored.
 */
const EVENT_WORK = 1_000_000;

/** What working out every event of one calendar may cost. */
export const CALENDAR_WORK = 60_000_000;

/** Thrown at an event that can't be read, or that asks for too much work. */
export class EventRefused extends Error {}

/** Work left to spend, taken from a larger budget too when it shares one. */
export class CalendarWork {
	/** Time zones already worked out under this budget, by their text. */
	readonly zones: Map<string, KnownZone>;
	private left: number;

	constructor(
		limit = EVENT_WORK,
		private readonly shared?: CalendarWork,
	) {
		this.left = limit;
		this.zones = shared?.zones ?? new Map();
	}

	get isSpent(): boolean {
		return this.left < 0;
	}

	spend(units: number): void {
		if (!Number.isFinite(units) || units < 0) throw new EventRefused();
		// One event takes no more than its own share from the others.
		this.shared?.spend(Math.max(0, Math.min(units, this.left)));
		this.left -= units;
		if (this.isSpent) throw new EventRefused();
	}
}

/** What an event answers with that can't be read, or asks for too much work. */
export const unreadableEvent = <T>(): CalendarResult<T> =>
	calendarFailure(
		"MalformedIcalendar",
		"the VEVENT has a date, a duration or a recurrence rule that can't be read",
	);

/** An `EventRefused` as the refusal it stands for. Every other fault goes up. */
export const refusing = <T>(
	read: () => Promise<CalendarResult<T>>,
): Promise<CalendarResult<T>> =>
	read().catch((error: unknown) => {
		if (!(error instanceof EventRefused)) throw error;
		return unreadableEvent<T>();
	});

/** Pays for reading text: for its length, its lines and the values in a line. */
export const payForText = (text: string, work: CalendarWork): void => {
	let units = text.length / 10;
	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (character === "\n") units += 20;
		if (character === "," || character === ";") units += 1;
	}
	work.spend(units);
};

/**
 * ical.js's own iterator over a rule, paying for each step it takes: every step
 * goes through one of these three methods. `rules` is how many the series has.
 */
export const ruleIterator = (
	rule: ICAL.Recur,
	dtstart: ICAL.Time,
	work: CalendarWork,
	rules = 1,
): ICAL.RecurIterator => {
	const values = Object.values(rule.parts).flat().length;
	// What ical.js counts to get from one date to the next.
	const byDay = rule.freq === "DAILY" || rule.freq === "WEEKLY";
	const step = 3 + rules + values + rule.interval / (byDay ? 1 : 1000);
	work.spend(100 + values * values + step);

	class PaidIterator extends ICAL.RecurIterator {
		override check_contracting_rules(): boolean {
			work.spend(step);
			return super.check_contracting_rules();
		}
		override increment_month(): void {
			work.spend(step);
			super.increment_month();
		}
		override increment_year(years: number): void {
			work.spend(step);
			super.increment_year(years);
		}
	}
	return new PaidIterator({ rule, dtstart });
};

/** The rule, or null for one ical.js can't read. */
const readRule = (property: ICAL.Property): ICAL.Recur | null => {
	try {
		const rule = property.getFirstValue();
		return rule instanceof ICAL.Recur ? rule : null;
	} catch {
		return null;
	}
};

/** Makes ical.js pay for every rule it follows in these components. */
export const payForRules = (
	components: readonly ICAL.Component[],
	work: CalendarWork,
): void => {
	for (const component of components) {
		const properties = component.getAllProperties("rrule");
		for (const property of properties) {
			const rule = readRule(property);
			if (!rule) continue;
			rule.iterator = (dtstart) =>
				ruleIterator(rule, dtstart, work, properties.length);
		}
	}
};

/** A fortnight, in the seconds `changeSeconds` counts. */
const FORTNIGHT = 14 * 86_400;

/** When a zone changes its clock. */
type ZoneChange = Record<
	"year" | "month" | "day" | "hour" | "minute" | "second",
	number
>;

/** What a time zone comes to, up to and including a year. */
interface KnownZone {
	changes: ZoneChange[];
	throughYear: number;
	/** The most changes in a fortnight: a look-up goes past those around it. */
	lookup: number;
}

/** How many zones a budget keeps, and how large one may be. */
const KNOWN_ZONES = 20;
const KNOWN_ZONE_SIZE = 20_000;

/** A change on a scale of seconds where every month has 31 days. */
const changeSeconds = (change: ZoneChange): number =>
	((change.year * 12 + change.month) * 31 + change.day) * 86_400 +
	change.hour * 3600 +
	change.minute * 60 +
	change.second;

const mostInAFortnight = (changes: readonly ZoneChange[]): number => {
	const seconds = changes.map(changeSeconds);
	let first = 0;
	let most = 1;
	for (const [last, second] of seconds.entries()) {
		while (second - (seconds[first] ?? 0) > FORTNIGHT) first += 1;
		most = Math.max(most, last - first + 1);
	}
	return most;
};

/**
 * ical.js's own time zone, paying for each time it works out its changes and
 * for each offset it looks up. Events that share a budget share what their
 * zones come to as well: a feed names the same few in all of its events.
 */
class PaidTimezone extends ICAL.Timezone {
	private readonly text: string;
	private known: KnownZone = { changes: [], throughYear: -1, lookup: 1 };

	constructor(
		component: ICAL.Component,
		tzid: string,
		private readonly work: CalendarWork,
	) {
		super({ component, tzid });
		this.text = component.toString();
	}

	override _expandComponent(
		component: ICAL.Component,
		year: number,
		changes: ZoneChange[],
	): unknown {
		this.work.spend(5 + component.jCal[1].length);
		return super._expandComponent(component, year, changes);
	}

	override _ensureCoverage(year: number): void {
		if (year > this.known.throughYear) {
			const shared = this.work.zones.get(this.text);
			this.known =
				shared && year <= shared.throughYear ? shared : this.workOut(year);
			this.changes = this.known.changes;
		}
		this.work.spend(this.known.lookup);
	}

	private workOut(year: number): KnownZone {
		const last = Math.max(year, new Date().getUTCFullYear());
		this.changes = [];
		super._ensureCoverage(last);
		this.work.spend(this.changes.length);
		const known = {
			changes: this.changes,
			throughYear: last + ICAL.Timezone.EXTRA_COVERAGE,
			lookup: mostInAFortnight(this.changes),
		};
		const { zones } = this.work;
		const size = this.text.length + this.changes.length * 10;
		if (
			size <= KNOWN_ZONE_SIZE &&
			(zones.size < KNOWN_ZONES || zones.has(this.text))
		) {
			zones.set(this.text, known);
		}
		return known;
	}
}

/**
 * Has every date in the resource look its time zone up in one that pays, or in
 * the platform when the resource doesn't define the zone it names.
 */
export const payForZones = (
	calendar: ICAL.Component,
	work: CalendarWork,
): void => {
	const zones = new Map<string, ICAL.Timezone>();
	for (const zone of calendar.getAllSubcomponents("vtimezone")) {
		const tzid = zone.getFirstPropertyValue("tzid");
		if (typeof tzid !== "string" || zones.has(tzid)) continue;
		zones.set(tzid, new PaidTimezone(zone, tzid, work));
	}
	calendar.getTimeZoneByID = (tzid) => {
		if (!zones.has(tzid) && isResolvableZone(tzid)) {
			zones.set(tzid, new PlatformTimezone({ tzid }));
		}
		return zones.get(tzid) as ICAL.Timezone;
	};
};

/** The next date of a series. One ical.js gives up on is a refusal. */
export const nextDate = (
	iterator: Pick<ICAL.RecurExpansion, "next">,
): ICAL.Time | null => {
	try {
		return iterator.next();
	} catch {
		throw new EventRefused();
	}
};
