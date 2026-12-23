import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";

/**
 * What working one event out may cost, a few seconds at most. A step of a
 * recurrence rule costs 4 and 1 for each value it lists, and an occurrence 30,
 * so a daily event spends about 25 000 on the two years that are stored.
 */
const EVENT_WORK = 1_000_000;

/** Thrown at an event that can't be read, or that asks for too much work. */
export class EventRefused extends Error {}

/** Work left to spend, taken from a larger budget too when it shares one. */
export class CalendarWork {
	private left: number;

	constructor(
		limit = EVENT_WORK,
		private readonly shared?: CalendarWork,
	) {
		this.left = limit;
	}

	get isSpent(): boolean {
		return this.left < 0;
	}

	spend(units: number): void {
		// One event takes no more than its own share from the others.
		this.shared?.spend(Math.max(0, Math.min(units, this.left)));
		this.left -= units;
		if (this.isSpent) throw new EventRefused();
	}
}

/** An `EventRefused` as the refusal it stands for. Every other fault goes up. */
export const refusing = <T>(
	read: () => Promise<CalendarResult<T>>,
): Promise<CalendarResult<T>> =>
	read().catch((error: unknown) => {
		if (!(error instanceof EventRefused)) throw error;
		return calendarFailure<T>(
			"MalformedIcalendar",
			"the VEVENT has a date, a duration or a recurrence rule that can't be read",
		);
	});

/**
 * ical.js's own iterator over a rule, paying for each step it takes: every step
 * goes through one of these three methods.
 */
export const ruleIterator = (
	rule: ICAL.Recur,
	dtstart: ICAL.Time,
	work: CalendarWork,
): ICAL.RecurIterator => {
	const values = Object.values(rule.parts).flat().length;
	// What ical.js counts to get from one date to the next.
	const byDay = rule.freq === "DAILY" || rule.freq === "WEEKLY";
	const step = 4 + values + rule.interval / (byDay ? 1 : 1000);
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
		for (const property of component.getAllProperties("rrule")) {
			const rule = readRule(property);
			if (!rule) continue;
			rule.iterator = (dtstart) => ruleIterator(rule, dtstart, work);
		}
	}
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
