import type { CalendarAttendee } from "@remit/api-openapi-types";
import {
	CalendarAttendeeStatus,
	CalendarEventStatus,
} from "@remit/domain-enums";
import type { EventField } from "@remit/mail-oauth-service";
import ICAL from "ical.js";
import type { CalendarResult } from "./errors.js";
import {
	type ParsedCalendar,
	parseEventPart,
	serializeCalendar,
} from "./parse.js";
import { attendeeLineOf, attendeesOf, organizerOf } from "./participation.js";
import { hasRecurrence, projectEventDisplay, readString } from "./project.js";
import {
	canonicalZone,
	dtEndTzid,
	dtStartTzid,
	resolveTime,
	tzidOf,
} from "./time.js";
import { refusing } from "./work.js";

/**
 * What to do with a field the person changed. `Send`: the provider still has
 * the old value. `Landed`: it has the person's value already. `Conflict`: only
 * the person can say.
 */
export type FieldOutcome = "Send" | "Landed" | "Conflict";

export interface FieldComparison {
	field: EventField;
	outcome: FieldOutcome;
}

/** One part of an event three times, each a VCALENDAR with one VEVENT. */
export interface EventVersions {
	/** As the person saw it before the change. */
	before: string;
	/** As the person left it. */
	mine: string;
	/** As the provider has it now. */
	theirs: string;
}

type FieldKind = Exclude<EventField["kind"], "Guest">;

/** An event with each field in one spelling, so equal text is an equal value. */
interface EventValues {
	fields: Record<FieldKind, string>;
	startMs: number;
	endMs: number;
	/** The dates of a series that its EXDATEs leave out. Empty without a series. */
	leftOut: Set<string>;
	organizer: string;
	guests: Map<string, CalendarAttendee["status"]>;
}

/** Reads one time as the moment it is, however it is written. */
type MomentReader = (
	time: ICAL.Time,
	tzid: string,
) => { ms: number; key: string };

/**
 * `withZone` keeps the zone in the key. A series needs that: 09:00 in Amsterdam
 * and 08:00 in UTC are one moment in winter and two in summer.
 */
const momentReader =
	(timezone: string, withZone: boolean): MomentReader =>
	(time, tzid) => {
		const zone =
			time.zone === ICAL.Timezone.utcTimezone
				? "UTC"
				: canonicalZone(tzid || timezone);
		const { instantMs, isoUtc } = resolveTime(time, zone ?? "", zone ?? "");
		if (time.isDate) return { ms: instantMs, key: time.toString() };
		// Nobody can tell what moment this is, so only the same text is the same.
		if (!zone && tzid && time.zone === ICAL.Timezone.localTimezone) {
			return { ms: instantMs, key: `${tzid} ${time}` };
		}
		return {
			ms: instantMs,
			key: withZone ? `${isoUtc} ${zone ?? tzid}` : isoUtc,
		};
	};

const textOf = (event: ICAL.Component, name: string): string =>
	readString(event, name).normalize("NFC").replace(/\r\n?/g, "\n").trim();

/**
 * A rule with its parts in one order, what the start implies written out, and
 * what changes no date left out.
 */
const ruleKey = (
	rule: ICAL.Recur,
	start: ICAL.Time,
	tzid: string,
	momentOf: MomentReader,
): string => {
	const parts: Record<string, (string | number)[]> = { ...rule.parts };
	const weekday = ICAL.Recur.numericDayToIcalDay(start.dayOfWeek());
	const picksDays = ["BYDAY", "BYMONTHDAY", "BYYEARDAY", "BYWEEKNO"].some(
		(name) => parts[name],
	);
	if (!picksDays && rule.freq === "WEEKLY") parts.BYDAY = [weekday];
	if (!picksDays && (rule.freq === "MONTHLY" || rule.freq === "YEARLY")) {
		parts.BYMONTHDAY = [start.day];
		if (rule.freq === "YEARLY") parts.BYMONTH ??= [start.month];
	}
	const weekStartCounts =
		parts.BYWEEKNO ||
		(rule.freq === "WEEKLY" &&
			rule.interval > 1 &&
			parts.BYDAY?.join() !== weekday);
	return [
		`FREQ=${rule.freq}`,
		`INTERVAL=${rule.interval}`,
		...(weekStartCounts ? [`WKST=${rule.wkst}`] : []),
		...(rule.count === null ? [] : [`COUNT=${rule.count}`]),
		...(rule.until ? [`UNTIL=${momentOf(rule.until, tzid).key}`] : []),
		...Object.entries(parts)
			.map(([name, values]) => {
				const plain = values.map((value) => String(value).replace("+", ""));
				return `${name}=${[...new Set(plain)].sort().join()}`;
			})
			.sort(),
	].join(";");
};

const datesOf = (
	event: ICAL.Component,
	name: "rdate" | "exdate",
	momentOf: MomentReader,
): Set<string> =>
	new Set(
		event
			.getAllProperties(name)
			.flatMap((property) =>
				property
					.getValues()
					.map((value) =>
						value instanceof ICAL.Time
							? momentOf(value, tzidOf(property)).key
							: String(value),
					),
			),
	);

const valuesOf = (
	{ master }: ParsedCalendar,
	timezone: string,
	repeats: boolean,
): EventValues => {
	const event = new ICAL.Event(master);
	const startTzid = dtStartTzid(master);
	const momentOf = momentReader(timezone, repeats);
	const dateOf = momentReader(timezone, false);
	const start = momentOf(event.startDate, startTzid);
	const end = momentOf(event.endDate, dtEndTzid(master));
	const rules = master
		.getAllProperties("rrule")
		.map((property) => property.getFirstValue())
		.filter((rule) => rule instanceof ICAL.Recur)
		.map((rule) => ruleKey(rule, event.startDate, startTzid, dateOf));
	const repeat = [...rules, ...datesOf(master, "rdate", dateOf)];
	const display = projectEventDisplay(master);
	return {
		fields: {
			Summary: textOf(master, "summary"),
			Description: textOf(master, "description"),
			Location: textOf(master, "location"),
			Start: start.key,
			End: end.key,
			RecurrenceRule: repeat.sort().join("\n"),
			Status: display.status,
			Transparency: display.transparency,
		},
		startMs: start.ms,
		endMs: end.ms,
		leftOut: repeat.length > 0 ? datesOf(master, "exdate", dateOf) : new Set(),
		organizer: organizerOf(master),
		guests: new Map(
			attendeesOf(master).map((guest) => [guest.email, guest.status]),
		),
	};
};

/** Reads versions of one part, side by side in one spelling. */
const readVersions = async (
	versions: string[],
	timezone: string,
): Promise<CalendarResult<EventValues[]>> => {
	const parts: ParsedCalendar[] = [];
	for (const icalData of versions) {
		const part = await parseEventPart(icalData);
		if (!part.ok) return part;
		parts.push(part.value);
	}
	const repeats = parts.some(hasRecurrence);
	return {
		ok: true,
		value: parts.map((part) => valuesOf(part, timezone, repeats)),
	};
};

/** The guests of every version. An organizer is on the event as its organizer. */
const guestsOf = (...versions: EventValues[]): string[] => {
	const guests = new Set(versions.flatMap(({ guests }) => [...guests.keys()]));
	for (const { organizer } of versions) guests.delete(organizer);
	return [...guests];
};

const outcomeOf = <T>(before: T, mine: T, theirs: T): FieldOutcome | null => {
	if (mine === before) return null;
	if (theirs === mine) return "Landed";
	return theirs === before ? "Send" : "Conflict";
};

/** What a person changes about a guest is that they are asked, or their answer. */
const guestOutcome = (
	before: CalendarAttendee["status"] | undefined,
	mine: CalendarAttendee["status"] | undefined,
	theirs: CalendarAttendee["status"] | undefined,
): FieldOutcome | null => {
	const invited = !before && mine === CalendarAttendeeStatus.NeedsAction;
	if (invited && theirs) return "Landed";
	// Taking a guest off the list also holds when they answered since.
	if (before && !mine) return theirs ? "Send" : "Landed";
	// A provider asks a guest again when the event moved. No answer clashes then.
	const outcome = outcomeOf(before, mine, theirs);
	const isAskedAgain = before && theirs === CalendarAttendeeStatus.NeedsAction;
	return outcome === "Conflict" && isAskedAgain ? "Send" : outcome;
};

/** Whether one version leaves out a date that the other doesn't. */
const leavesOutMore = (version: EventValues, than: EventValues): boolean =>
	[...version.leftOut].some((date) => !than.leftOut.has(date));

/**
 * EXDATEs are compared date by date and not as text. A provider can keep a date
 * that was left out as a part of its own, so one that its series doesn't
 * mention is no change.
 */
const ruleOutcome = (
	before: EventValues,
	mine: EventValues,
	theirs: EventValues,
): FieldOutcome | null => {
	const rule = outcomeOf(
		before.fields.RecurrenceRule,
		mine.fields.RecurrenceRule,
		theirs.fields.RecurrenceRule,
	);
	// A date that was left out already is at the provider, listed or kept apart.
	// Nobody can tell where the ones kept apart are after the series moved, so
	// from then on the provider has to list every one. That also goes for a move
	// to another zone alone, where each date can still be the same moment.
	const moved = before.fields.Start !== mine.fields.Start;
	if (
		!rule &&
		!(moved && mine.leftOut.size > 0) &&
		!leavesOutMore(mine, before) &&
		!leavesOutMore(before, mine)
	) {
		return null;
	}

	const waiting =
		[...mine.leftOut].some(
			(date) =>
				!theirs.leftOut.has(date) && (moved || !before.leftOut.has(date)),
		) ||
		[...theirs.leftOut].some(
			(date) => before.leftOut.has(date) && !mine.leftOut.has(date),
		);
	if (theirs.fields.RecurrenceRule === mine.fields.RecurrenceRule && !waiting) {
		return "Landed";
	}
	return changedRule(before, theirs) && changedRule(mine, theirs)
		? "Conflict"
		: "Send";
};

const changedRule = (before: EventValues, theirs: EventValues): boolean =>
	theirs.fields.RecurrenceRule !== before.fields.RecurrenceRule ||
	leavesOutMore(theirs, before);

/**
 * Turns `Send` into `Conflict` where a field fits by itself, but what the event
 * would become is something nobody chose.
 */
const askWhereSidesClash = (
	outcomes: Map<FieldKind, FieldOutcome>,
	before: EventValues,
	mine: EventValues,
	theirs: EventValues,
): void => {
	const ask = (...kinds: FieldKind[]): void => {
		for (const kind of kinds) {
			if (outcomes.get(kind) === "Send") outcomes.set(kind, "Conflict");
		}
	};

	// A rule counts from the start of its series, so the two belong together.
	if (changedRule(before, theirs) && changedRule(mine, theirs)) ask("Start");
	if (
		theirs.fields.Start !== before.fields.Start &&
		theirs.fields.Start !== mine.fields.Start
	) {
		ask("RecurrenceRule");
	}

	// One side's end before the other side's start.
	const startMs = outcomes.has("Start") ? mine.startMs : theirs.startMs;
	const endMs = outcomes.has("End") ? mine.endMs : theirs.endMs;
	const asThePersonLeftIt = startMs === mine.startMs && endMs === mine.endMs;
	if (!asThePersonLeftIt && endMs <= startMs) ask("Start", "End");
};

/**
 * Says of every field the person changed what to do with it. A field that only
 * the provider changed isn't in the answer, so nothing is to be written for it.
 *
 * One `Conflict` is enough to write nothing at all and ask the person. The same
 * goes for a refusal: a version that can't be read can't be compared.
 *
 * `collectionTimezone` is where a time without a zone is read.
 */
export const compareEventVersions = (
	versions: EventVersions,
	collectionTimezone: string,
): Promise<CalendarResult<FieldComparison[]>> =>
	refusing(async () => {
		const read = await readVersions(
			[versions.before, versions.mine, versions.theirs],
			collectionTimezone,
		);
		if (!read.ok) return read;
		const [before, mine, theirs] = read.value as [
			EventValues,
			EventValues,
			EventValues,
		];

		const outcomes = new Map<FieldKind, FieldOutcome>();
		for (const kind of Object.keys(before.fields) as FieldKind[]) {
			const outcome =
				kind === "RecurrenceRule"
					? ruleOutcome(before, mine, theirs)
					: outcomeOf(
							before.fields[kind],
							mine.fields[kind],
							theirs.fields[kind],
						);
			if (outcome) outcomes.set(kind, outcome);
		}
		askWhereSidesClash(outcomes, before, mine, theirs);

		const compared: FieldComparison[] = [...outcomes].map(
			([kind, outcome]) => ({ field: { kind }, outcome }),
		);
		for (const email of guestsOf(before, mine, theirs)) {
			const outcome = guestOutcome(
				before.guests.get(email),
				mine.guests.get(email),
				theirs.guests.get(email),
			);
			if (outcome) compared.push({ field: { kind: "Guest", email }, outcome });
		}

		const calledOff =
			theirs.fields.Status === CalendarEventStatus.Cancelled &&
			before.fields.Status !== CalendarEventStatus.Cancelled;
		if (!calledOff) return { ok: true, value: compared };
		return {
			ok: true,
			value: compared.map(({ field, outcome }) => ({
				field,
				outcome: outcome === "Send" ? "Conflict" : outcome,
			})),
		};
	});

/**
 * What changed at the provider since the person last saw the event, for a
 * delete: that goes out only when nothing did. A guest's answer is no change.
 */
export const changedAtProvider = (
	versions: Omit<EventVersions, "mine">,
	collectionTimezone: string,
): Promise<CalendarResult<EventField[]>> =>
	refusing(async () => {
		const read = await readVersions(
			[versions.before, versions.theirs],
			collectionTimezone,
		);
		if (!read.ok) return read;
		const [before, theirs] = read.value as [EventValues, EventValues];
		const kinds = (Object.keys(before.fields) as FieldKind[]).filter((kind) =>
			kind === "RecurrenceRule"
				? changedRule(before, theirs)
				: before.fields[kind] !== theirs.fields[kind],
		);
		const guests = guestsOf(before, theirs).filter(
			(email) => before.guests.has(email) !== theirs.guests.has(email),
		);
		return {
			ok: true,
			value: [
				...kinds.map((kind) => ({ kind })),
				...guests.map((email) => ({ kind: "Guest" as const, email })),
			],
		};
	});

/** The lines of a VEVENT that hold each field. */
const LINES: Record<FieldKind, string[]> = {
	Summary: ["summary"],
	Description: ["description"],
	Location: ["location"],
	Start: ["dtstart"],
	End: ["dtend", "duration"],
	RecurrenceRule: ["rrule", "exrule", "rdate", "exdate"],
	Status: ["status"],
	Transparency: ["transp"],
};

/** What says when an event happens. Half of each side is a time nobody chose. */
const WHEN: FieldKind[] = ["Start", "End", "RecurrenceRule"];

/**
 * The person's changes on top of the provider's version: what an event becomes
 * when the person keeps theirs. A field that only the provider changed keeps the
 * provider's value. When both changed when the event happens, all of that comes
 * from the person. Null when the provider has everything already.
 */
export const keepMine = async (
	versions: EventVersions,
	collectionTimezone: string,
): Promise<CalendarResult<string | null>> => {
	const compared = await compareEventVersions(versions, collectionTimezone);
	if (!compared.ok) return compared;
	const waiting = compared.value.filter(({ outcome }) => outcome !== "Landed");
	if (waiting.length === 0) return { ok: true, value: null };
	return refusing(async () => {
		const kept = await parseEventPart(versions.theirs);
		if (!kept.ok) return kept;
		const mine = await parseEventPart(versions.mine);
		if (!mine.ok) return mine;
		const { component, master: event } = kept.value;
		const { master: source } = mine.value;

		const kinds = new Set<FieldKind>();
		for (const { field, outcome } of waiting) {
			if (field.kind === "Guest") {
				const line = attendeeLineOf(event, field.email);
				const wanted = attendeeLineOf(source, field.email);
				if (line && wanted) {
					const answer = wanted.getFirstParameter("partstat");
					line.setParameter("partstat", answer || "NEEDS-ACTION");
				} else if (wanted) event.addProperty(wanted);
				else if (line) event.removeProperty(line);
				continue;
			}
			kinds.add(field.kind);
			if (outcome === "Conflict" && WHEN.includes(field.kind)) {
				for (const kind of WHEN) kinds.add(kind);
			}
		}
		const lines = [...kinds].flatMap((kind) => LINES[kind]);
		if (!event.hasProperty("organizer")) lines.push("organizer");
		for (const name of lines) {
			event.removeAllProperties(name);
			for (const line of source.getAllProperties(name)) event.addProperty(line);
		}
		return { ok: true, value: serializeCalendar(component) };
	});
};
