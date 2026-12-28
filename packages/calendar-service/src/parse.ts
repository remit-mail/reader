import ICAL from "ical.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { hasRecurrence } from "./project.js";
import { putUntilOnClock, undefinedZoneOf } from "./time.js";
import {
	CalendarWork,
	EventRefused,
	nextDate,
	payForRules,
	payForText,
	payForZones,
	refusing,
	unreadableEvent,
} from "./work.js";

/** Components a VEVENT-only collection accepts at the top level of a resource. */
const ACCEPTED_COMPONENTS = new Set(["vevent", "vtimezone"]);

export interface ParsedCalendar {
	/** The VCALENDAR, with every property and component the input carried. */
	component: ICAL.Component;
	/** The VEVENT without a RECURRENCE-ID. */
	master: ICAL.Component;
	/** The VEVENTs carrying a RECURRENCE-ID, in document order. */
	overrides: ICAL.Component[];
	uid: string;
	/** What working this event out may still cost. */
	work: CalendarWork;
	/** What writing one occurrence out costs, its title not counted. */
	occurrenceWork: number;
}

/**
 * Serializes a VCALENDAR back to iCalendar text.
 *
 * Lossless by construction: ical.js keeps every property it parsed, including
 * ones it has no design rule for, so an X- property or a whole unknown
 * component survives the round trip. The output is always CRLF (RFC 5545 3.1),
 * whatever the input used.
 *
 * The write path does not call this. A resource is stored as the bytes it
 * arrived in — LF-only ones included — because the etag is a digest of exactly
 * what the writer sent; running a stored resource through here would rewrite
 * its line endings, refold its long lines, and move the tag of a resource
 * nobody edited. This is for building a VCALENDAR, not for keeping one.
 */
export const serializeCalendar = (component: ICAL.Component): string =>
	component.toString();

/** A line with more than 16 KB of parameters, quoted text not counted. */
const OVERLONG_PARAMETERS = /^(?:[^:"\r\n]|"[^"\r\n]*"){16384}/m;

/** A component as ical.js parses it: its name, its properties and its components. */
type JCal = [name: string, properties: unknown[], components: JCal[]];

/** The one component a document holds, or one without a name when it is empty. */
const onlyComponentOf = (
	components: JCal[],
): CalendarResult<ICAL.Component> => {
	const [only, ...others] = components;
	if (others.length === 0) {
		return { ok: true, value: new ICAL.Component(only ?? []) };
	}
	return components.every(([name]) => name === "vcalendar")
		? calendarFailure("SeveralCalendars", "expected one VCALENDAR, found more")
		: calendarFailure("NotACalendar", "expected a VCALENDAR, found more");
};

/**
 * ical.js's parser in a promise, so unreadable bytes arrive as a rejection to
 * branch on rather than a synchronous throw.
 */
export const readCalendarComponent = (
	icalData: string,
): Promise<CalendarResult<ICAL.Component>> =>
	new Promise<JCal[]>((resolve) => {
		if (OVERLONG_PARAMETERS.test(icalData.replace(/\r?\n[ \t]/g, ""))) {
			throw new Error("a line carries too many parameters");
		}
		// ical.js gives a single component as itself and any other number as a list.
		const read = ICAL.parse(icalData) as unknown as JCal | JCal[];
		resolve(typeof read[0] === "string" ? [read as JCal] : (read as JCal[]));
	}).then(onlyComponentOf, (error: unknown) =>
		calendarFailure<ICAL.Component>(
			"MalformedIcalendar",
			error instanceof Error ? error.message : "unreadable iCalendar data",
		),
	);

/** Thrown at a line ical.js can't read, so a fault of ours isn't taken for one. */
class UnreadableLine extends Error {}

/**
 * Reads a VCALENDAR as `readCalendarComponent` does, but gives each component in
 * it to `take` as soon as that one ends, and answers the calendar without them.
 */
export const readCalendarInParts = (
	icalData: string,
	take: (part: ICAL.Component) => void,
): CalendarResult<ICAL.Component> => {
	const root: JCal[] = [];
	const state = { component: root as unknown as JCal, stack: [root] };
	const read = (line: string): void => {
		try {
			if (OVERLONG_PARAMETERS.test(line)) {
				throw new Error("a line carries too many parameters");
			}
			ICAL.parse._handleContentLine(line, state as never);
		} catch (error) {
			throw new UnreadableLine("unreadable iCalendar data", { cause: error });
		}
	};
	try {
		ICAL.parse._eachLine(icalData, (_error, line) => {
			read(line);
			// Two on the stack: the calendar is open, and nothing in it is.
			const ended = state.stack.length === 2 && state.component[2].pop();
			if (ended) take(new ICAL.Component(ended));
		});
	} catch (error) {
		if (!(error instanceof UnreadableLine)) throw error;
		return calendarFailure("MalformedIcalendar", error.message);
	}
	if (state.stack.length > 1) {
		return calendarFailure("MalformedIcalendar", "a component does not end");
	}
	return onlyComponentOf(root);
};

/** The last year iCalendar can write a date in. */
const LAST_YEAR = 9999;

/** Deeper than any component iCalendar defines. */
const MAX_DEPTH = 10;

/** Whether a component nests deeper than any event does. */
export const nestsTooDeep = (
	component: ICAL.Component,
	left = MAX_DEPTH,
): boolean =>
	left === 0 ||
	component
		.getAllSubcomponents()
		.some((child) => nestsTooDeep(child, left - 1));

/** How long a duration is with every part of it counted up, in hours. */
const hoursOf = (value: unknown): number =>
	value instanceof ICAL.Duration
		? Math.abs(value.weeks) * 168 +
			Math.abs(value.days) * 24 +
			Math.abs(value.hours) +
			Math.abs(value.minutes) / 60 +
			Math.abs(value.seconds) / 3600
		: 0;

const monthsBetween = (from: ICAL.Time, to: ICAL.Time): number =>
	Math.abs(to.toUnixTime() - from.toUnixTime()) / (30 * 86_400);

/** The text of the rule stays as it is. */
const readUntilOnSeriesClock = (master: ICAL.Component): void => {
	const zone = undefinedZoneOf(master);
	for (const property of master.getAllProperties("rrule")) {
		const rule = property.getFirstValue();
		if (rule instanceof ICAL.Recur) putUntilOnClock(rule, zone);
	}
};

/**
 * Has ical.js read everything that says when the event happens, and pays for it.
 *
 * It parses a date, a duration or a rule only when it is asked for one, and
 * throws at one it can't read, with the value in its message. Everything the
 * projection and the expansion ask for is asked for here first. Only ical.js
 * and the payment run in here, so a throw is about the event and never a fault
 * of ours.
 */
const readTimes = (calendar: ParsedCalendar, recurs: boolean): void => {
	const { component, master, overrides, work } = calendar;
	if (nestsTooDeep(component)) throw new EventRefused();
	const events = [master, ...overrides];
	work.spend(events.length * 100);
	payForZones(component, work);
	payForRules(
		[
			master,
			...component
				.getAllSubcomponents("vtimezone")
				.flatMap((zone) => zone.getAllSubcomponents()),
		],
		work,
	);
	readUntilOnSeriesClock(master);
	let properties = 0;
	let months = 0;
	for (const vevent of events) {
		const slot = vevent.getFirstPropertyValue("recurrence-id");
		if (!vevent.hasProperty("dtstart")) {
			if (slot instanceof ICAL.Time) slot.utcOffset();
			continue;
		}
		if (recurs || !vevent.hasProperty("dtend")) {
			work.spend(hoursOf(vevent.getFirstPropertyValue("duration")));
		}
		const event = new ICAL.Event(vevent);
		event.startDate.utcOffset();
		event.endDate.utcOffset();
		if (event.endDate.year > LAST_YEAR) throw new EventRefused();
		if (slot instanceof ICAL.Time) {
			months = Math.max(months, monthsBetween(slot, event.startDate));
		}
		if (recurs) months = Math.max(months, hoursOf(event.duration) / 720);
		properties = Math.max(properties, vevent.jCal[1].length);
	}
	calendar.occurrenceWork = 30 + properties / 10 + months;
	if (!recurs || !master.hasProperty("dtstart")) return;

	const rules = master.getAllProperties("rrule");
	const rdates = master.getAllProperties("rdate");
	const exdates =
		rules.length + rdates.length > 0 ? master.getAllProperties("exdate") : [];
	const dates = [...rdates, ...exdates].reduce(
		(count, property) => count + property.jCal.length,
		0,
	);
	work.spend(dates * 10);
	for (const property of rdates) {
		for (const time of property.getValues()) time.utcOffset();
	}
	for (const property of exdates) {
		for (const value of property.getValues()) {
			if (value instanceof ICAL.Time) value.utcOffset();
		}
	}
	const { startDate } = new ICAL.Event(master);
	for (const property of rules) {
		const rule = property.getFirstValue();
		if (rule instanceof ICAL.Recur) nextDate(rule.iterator(startDate));
	}
};

/**
 * Reads and validates a VCALENDAR carrying exactly one event.
 *
 * Every refusal is a returned value. The input is client-supplied bytes, so a
 * malformed resource is an ordinary outcome of this function rather than a
 * fault.
 */
export const parseCalendar = (
	icalData: string,
	work = new CalendarWork(),
): Promise<CalendarResult<ParsedCalendar>> =>
	refusing(() => readEvent(icalData, work));

/**
 * Reads a guest's reply as `parseCalendar` does, and also one that holds only
 * the dates it answers (RFC 5546 3.2.3). The first of those is then the
 * `master`. A VEVENT of a reply may lack its DTSTART too. Nothing read this way
 * may be stored.
 */
export const parseReply = (
	icalData: string,
	work = new CalendarWork(),
): Promise<CalendarResult<ParsedCalendar>> =>
	refusing(() => readEvent(icalData, work, { isReply: true }));

/**
 * Reads one part of an event: a VCALENDAR with one VEVENT, which is a single
 * event, a series without its changed dates, or one changed date alone. Its
 * VEVENT comes back as the `master`, also when it carries a RECURRENCE-ID.
 */
export const parseEventPart = (
	icalData: string,
	work = new CalendarWork(),
): Promise<CalendarResult<ParsedCalendar>> =>
	refusing(async () => {
		const read = await readEvents(icalData, work);
		if (!read.ok) return read;
		const { component, events } = read.value;
		if (events.length > 1) {
			return calendarFailure(
				"MultipleMasterEvents",
				`one part of an event is one VEVENT, and this one holds ${events.length}`,
			);
		}
		return readCalendar(component, events[0] as ICAL.Component, [], work);
	});

const readEvent = async (
	icalData: string,
	work: CalendarWork,
	{ isReply = false } = {},
): Promise<CalendarResult<ParsedCalendar>> => {
	const read = await readEvents(icalData, work);
	if (!read.ok) return read;
	const { component, events } = read.value;

	const masters = events.filter((event) => !event.hasProperty("recurrence-id"));
	if (masters.length === 0 && !isReply) {
		return calendarFailure(
			"NoMasterEvent",
			"every VEVENT carries a RECURRENCE-ID, so there is no event for them to override",
		);
	}
	if (masters.length > 1) {
		return calendarFailure(
			"MultipleMasterEvents",
			`one resource holds one event, and this one holds ${masters.length}`,
		);
	}
	const master = (masters[0] ?? events[0]) as ICAL.Component;
	return readCalendar(
		component,
		master,
		events.filter((event) => event !== master),
		work,
		{ isReply },
	);
};

/** The VEVENTs of a VCALENDAR that holds nothing beside them but time zones. */
const readEvents = async (
	icalData: string,
	work: CalendarWork,
): Promise<
	CalendarResult<{ component: ICAL.Component; events: ICAL.Component[] }>
> => {
	payForText(icalData, work);
	const read = await readCalendarComponent(icalData);
	if (!read.ok) return read;
	const component = read.value;

	if (component.name !== "vcalendar") {
		// A document with nothing in it names nothing: ical.js reads empty bytes
		// as a component with no name at all, and a suggestion read out of prose
		// carries exactly that. Naming what arrived is for a document that has a
		// root to name.
		return calendarFailure(
			"NotACalendar",
			component.name
				? `expected a VCALENDAR, found ${component.name.toUpperCase()}`
				: "expected a VCALENDAR, found nothing",
		);
	}

	const unsupported = component
		.getAllSubcomponents()
		.map((child) => child.name)
		.find((name) => !ACCEPTED_COMPONENTS.has(name));
	if (unsupported) {
		return calendarFailure(
			"UnsupportedComponent",
			`this calendar stores VEVENT only, and the resource carries a ${unsupported.toUpperCase()}`,
		);
	}

	const events = component.getAllSubcomponents("vevent");
	if (events.length === 0) {
		return calendarFailure("NoEvent", "the resource carries no VEVENT");
	}

	return { ok: true, value: { component, events } };
};

const readCalendar = (
	component: ICAL.Component,
	master: ICAL.Component,
	overrides: ICAL.Component[],
	work: CalendarWork,
	{ isReply = false } = {},
): CalendarResult<ParsedCalendar> => {
	const uid = master.getFirstPropertyValue("uid");
	if (typeof uid !== "string" || uid === "") {
		return calendarFailure("MissingUid", "the VEVENT declares no UID");
	}

	const mismatched = overrides.find(
		(event) => event.getFirstPropertyValue("uid") !== uid,
	);
	if (mismatched) {
		return calendarFailure(
			"MismatchedUid",
			"the VEVENTs in this resource declare different UIDs",
		);
	}

	const undated = [master, ...overrides].some(
		(event) => !event.hasProperty("dtstart"),
	);
	if (undated && !isReply) {
		return calendarFailure("MissingDtStart", "the VEVENT declares no DTSTART");
	}

	const calendar: ParsedCalendar = {
		component,
		master,
		overrides,
		uid,
		work,
		occurrenceWork: 0,
	};
	const recurs = hasRecurrence(calendar);
	try {
		readTimes(calendar, recurs);
	} catch {
		return unreadableEvent();
	}
	return { ok: true, value: calendar };
};

/** Text for a property. iCalendar has one kind of line break and no other control character. */
export const plainText = (text: string): string =>
	text
		.replace(/\r\n?/g, "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5545 TEXT excludes CONTROL.
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
