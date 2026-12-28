import {
	CALENDAR_PRODID,
	civilInZone,
	momentProperty,
	plainText,
	resolveTime,
	serializeCalendar,
} from "@remit/calendar-service";
import ICAL from "ical.js";
import type {
	EventFields,
	MicrosoftEvent,
	MicrosoftGuest,
	MicrosoftTime,
} from "./event.js";
import { dayOf, recurrenceOf, ruleOf, type SeriesStart } from "./recurrence.js";
import { Refusal } from "./refusal.js";
import { microsoftZoneOf, zoneOf } from "./zones.js";

/** An unknown CLASS reads as private. */
const CLASSES: Record<string, string> = {
	personal: "PRIVATE",
	private: "PRIVATE",
	confidential: "CONFIDENTIAL",
};

const PARTSTATS: Record<string, string> = {
	organizer: "ACCEPTED",
	accepted: "ACCEPTED",
	tentativelyAccepted: "TENTATIVE",
	declined: "DECLINED",
};

const RECURRENCE_WITHOUT_PLACE = ["rdate", "exrule"];

/** What only the calendar and the series of an event know. */
export interface Context {
	/** Whose calendar it is. */
	address: string;
	/** For one date of a series. */
	series?: MicrosoftEvent;
}

const addressOf = ({ emailAddress }: MicrosoftGuest = {}): string =>
	emailAddress?.address ?? "";

const sameAddress = (one: string, other: string): boolean =>
	one.toLowerCase() === other.toLowerCase();

const instantOf = (utc: string): number =>
	Date.parse(`${utc.replace(/Z$/, "").slice(0, 19)}Z`);

/** Microsoft's text ends in line breaks that nobody wrote. */
const descriptionOf = (text: string): string => plainText(text).trimEnd();

/** Whole days start at midnight in UTC, or in the zone of the event. */
const dateOf = (instant: number, zone: string | null): string => {
	for (const clock of ["UTC", zone ?? "UTC"]) {
		const civil = civilInZone(instant, clock);
		if (civil.hour === 0 && civil.minute === 0) return dayOf(civil);
	}
	throw new Error("a whole day that doesn't start at midnight");
};

const dateProperty = (name: string, date: string): ICAL.Property => {
	const property = new ICAL.Property(name);
	property.setValue(ICAL.Time.fromDateString(date));
	return property;
};

const timeProperty = (
	name: string,
	utc: string,
	timeZone: string,
	{ isAllDay, recurs }: { isAllDay: boolean; recurs: boolean },
): ICAL.Property => {
	const instant = instantOf(utc);
	const zone = zoneOf(timeZone);
	if (isAllDay) return dateProperty(name, dateOf(instant, zone));
	// In UTC one time stays right without its zone, and a series doesn't.
	if (recurs && zone === null) {
		throw new Error(`no such time zone for ${name}: "${timeZone}"`);
	}
	return momentProperty(name, instant, zone ?? "UTC", recurs);
};

/** Which date of its series this is, from the moment its series has it. */
export const dateOfSeries = (
	{ isAllDay, originalStartTimeZone }: MicrosoftEvent,
	originalStart: string,
): ICAL.Property =>
	timeProperty("recurrence-id", originalStart, originalStartTimeZone, {
		isAllDay,
		recurs: true,
	});

const startOf = (event: MicrosoftEvent, recurs: boolean): ICAL.Property =>
	timeProperty("dtstart", event.start.dateTime, event.originalStartTimeZone, {
		isAllDay: event.isAllDay,
		recurs,
	});

const zoneOfProperty = (property: ICAL.Property): string => {
	const time = property.getFirstValue();
	if (!(time instanceof ICAL.Time) || time.isDate) return "";
	return time.zone === ICAL.Timezone.utcTimezone
		? "UTC"
		: String(property.getParameter("tzid") ?? "");
};

const seriesStartOf = (property: ICAL.Property): SeriesStart => ({
	time: property.getFirstValue() as ICAL.Time,
	zone: zoneOfProperty(property),
});

/**
 * The dates that somebody took out of a series. Microsoft gives the day of each,
 * and the series has the time:
 * https://learn.microsoft.com/en-us/graph/api/event-get#example-4-get-a-seriesmaster-event-with-exceptions-and-canceled-occurrences-in-the-recurring-series
 */
export const cancelledDatesOf = (series: MicrosoftEvent): ICAL.Property[] => {
	const { time, zone } = seriesStartOf(startOf(series, true));
	return (series.cancelledOccurrences ?? []).map((id) => {
		const date = id.slice(-10);
		if (time.isDate) return dateProperty("recurrence-id", date);
		const on = ICAL.Time.fromDateString(date);
		on.isDate = false;
		on.hour = time.hour;
		on.minute = time.minute;
		on.second = time.second;
		const { instantMs } = resolveTime(on, zone, "");
		return momentProperty("recurrence-id", instantMs, zone, true);
	});
};

/** The way the calendar store keeps which date of a series this is. */
export const slotOf = (recurrenceId: ICAL.Property): string => {
	const { time, zone } = seriesStartOf(recurrenceId);
	return resolveTime(time, zone, "").isoUtc;
};

const personProperty = (
	name: "organizer" | "attendee",
	address: string,
	displayName: string | undefined,
	parameters: Record<string, string> = {},
): ICAL.Property => {
	const property = new ICAL.Property(name);
	property.setValue(`mailto:${address}`);
	if (displayName) property.setParameter("cn", plainText(displayName));
	for (const [parameter, value] of Object.entries(parameters)) {
		property.setParameter(parameter, value);
	}
	return property;
};

const guestsOf = (
	{ attendees, responseStatus }: MicrosoftEvent,
	address: string,
): ICAL.Property[] => {
	const own = responseStatus?.response ?? "none";
	const isOwn = (guest: MicrosoftGuest) =>
		sameAddress(addressOf(guest), address);
	// The invitation can be to an alias or a group.
	const isMissing =
		!["none", "organizer"].includes(own) && !attendees.some(isOwn);
	const guests = isMissing
		? [...attendees, { emailAddress: { address } }]
		: attendees;
	return guests.map((guest) => {
		const response = isOwn(guest) ? own : guest.status?.response;
		return personProperty(
			"attendee",
			addressOf(guest),
			guest.emailAddress?.name,
			{
				role: guest.type === "optional" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT",
				partstat: PARTSTATS[response ?? ""] ?? "NEEDS-ACTION",
				...(guest.type === "resource" && { cutype: "RESOURCE" }),
			},
		);
	});
};

const calendarWith = (vevent: ICAL.Component): string => {
	const calendar = new ICAL.Component("vcalendar");
	calendar.addPropertyWithValue("version", "2.0");
	calendar.addPropertyWithValue("prodid", CALENDAR_PRODID);
	calendar.addSubcomponent(vevent);
	return serializeCalendar(calendar);
};

const stampOf = ({ lastModifiedDateTime }: MicrosoftEvent): ICAL.Time =>
	ICAL.Time.fromJSDate(new Date(lastModifiedDateTime), true);

/** A date that isn't in its series any more. */
export const cancelledDate = (
	series: MicrosoftEvent,
	recurrenceId: ICAL.Property,
): string => {
	const vevent = new ICAL.Component("vevent");
	vevent.addPropertyWithValue("uid", series.iCalUId);
	vevent.addPropertyWithValue("dtstamp", stampOf(series));
	vevent.addPropertyWithValue("status", "CANCELLED");
	vevent.addProperty(recurrenceId);
	return calendarWith(vevent);
};

/**
 * One event of Microsoft's as iCalendar. Throws at a repeat that can't be read,
 * at a series in a time zone that nobody knows, and at a whole day that doesn't
 * start at midnight.
 */
export const toICalendar = (
	event: MicrosoftEvent,
	{ address, series }: Context,
): string => {
	const vevent = new ICAL.Component("vevent");
	const set = (name: string, value: string) => {
		if (value !== "") vevent.addPropertyWithValue(name, value);
	};
	// Microsoft gives a date another UID than its series.
	set("uid", (series ?? event).iCalUId);
	vevent.addPropertyWithValue("dtstamp", stampOf(event));
	set("summary", plainText(event.subject ?? ""));
	set("description", descriptionOf(event.body?.content ?? ""));
	set("location", plainText(event.location?.displayName ?? ""));
	set("class", CLASSES[event.sensitivity ?? ""] ?? "");
	set("transp", event.showAs === "free" ? "TRANSPARENT" : "OPAQUE");
	set(
		"status",
		event.isCancelled
			? "CANCELLED"
			: event.showAs === "tentative"
				? "TENTATIVE"
				: "CONFIRMED",
	);

	const recurs = Boolean(event.recurrence);
	if (series && event.originalStart) {
		vevent.addProperty(dateOfSeries(series, event.originalStart));
	}
	const start = startOf(event, recurs);
	vevent.addProperty(start);
	vevent.addProperty(
		timeProperty("dtend", event.end.dateTime, event.originalEndTimeZone, {
			isAllDay: event.isAllDay,
			recurs,
		}),
	);
	if (event.recurrence) {
		vevent.addPropertyWithValue(
			"rrule",
			ruleOf(event.recurrence, seriesStartOf(start)),
		);
	}

	// The calendar itself when the event is its own, whatever address it was made with.
	const organizer = event.isOrganizer ? address : addressOf(event.organizer);
	if (organizer !== "") {
		vevent.addProperty(
			personProperty(
				"organizer",
				organizer,
				event.organizer?.emailAddress?.name,
			),
		);
	}
	for (const guest of guestsOf(event, address)) vevent.addProperty(guest);
	const { joinUrl } = event.onlineMeeting ?? {};
	if (joinUrl) {
		const conference = new ICAL.Property("conference");
		conference.resetType("uri");
		conference.setValue(joinUrl);
		conference.setParameter("feature", "VIDEO");
		vevent.addProperty(conference);
	}
	return calendarWith(vevent);
};

/** What a person can change of an event, in the words of a write. */
export interface EventValues
	extends Required<Omit<EventFields, "body" | "location" | "attendees">> {
	description: string;
	location: string;
	isCancelled: boolean;
	guests: MicrosoftGuest[];
	/** Dates that are left out. Microsoft has those apart from the event. */
	leavesOutDates: boolean;
}

const onlyEvent = (icalData: string): ICAL.Component => {
	const events = new ICAL.Component(ICAL.parse(icalData)).getAllSubcomponents(
		"vevent",
	);
	const [event] = events;
	if (!event || events.length > 1) {
		throw new Error(`one part has one VEVENT, and this has ${events.length}`);
	}
	return event;
};

const readTime = (event: ICAL.Component, name: string): MicrosoftTime => {
	const property = event.getFirstProperty(name);
	const time = property?.getFirstValue();
	if (!property || !(time instanceof ICAL.Time)) {
		throw new Error(`an event without ${name}`);
	}
	if (time.isDate) {
		return { dateTime: `${dayOf(time)}T00:00:00`, timeZone: "UTC" };
	}
	return {
		dateTime: time.toString().slice(0, 19),
		timeZone: microsoftZoneOf(zoneOfProperty(property)),
	};
};

const readGuest = (property: ICAL.Property): MicrosoftGuest => {
	const parameter = (name: string) => property.getParameter(name);
	const address = String(property.getFirstValue()).replace(/^mailto:/i, "");
	const name = parameter("cn");
	return {
		emailAddress: { address, ...(typeof name === "string" && { name }) },
		type:
			parameter("cutype") === "RESOURCE"
				? "resource"
				: parameter("role") === "OPT-PARTICIPANT"
					? "optional"
					: "required",
		status: { response: String(parameter("partstat") ?? "NEEDS-ACTION") },
	};
};

/** The UID and the guests, which every invitation has, also one from elsewhere. */
export const readInvitation = (
	icalData: string,
): { uid: string; guests: MicrosoftGuest[] } => {
	const event = onlyEvent(icalData);
	return {
		uid: String(event.getFirstPropertyValue("uid") ?? ""),
		guests: event.getAllProperties("attendee").map(readGuest),
	};
};

/**
 * One part of an event in Microsoft's words. The answer of a guest stays in
 * iCalendar's. Throws a `Refusal` at what Microsoft has no place for.
 */
export const fromICalendar = (icalData: string): EventValues => {
	const event = onlyEvent(icalData);
	const text = (name: string): string =>
		event.getFirstPropertyValue(name)?.toString() ?? "";
	const status = text("status").toUpperCase();
	const start = event.getFirstProperty("dtstart");
	const rule = event.getFirstPropertyValue("rrule");
	if (RECURRENCE_WITHOUT_PLACE.some((name) => event.hasProperty(name))) {
		throw new Refusal("Microsoft can't repeat an event on dates of its own.");
	}
	return {
		subject: text("summary"),
		description: descriptionOf(text("description")),
		location: text("location"),
		showAs:
			text("transp").toUpperCase() === "TRANSPARENT"
				? "free"
				: status === "TENTATIVE"
					? "tentative"
					: "busy",
		isCancelled: status === "CANCELLED",
		isAllDay:
			(start?.getFirstValue() as ICAL.Time | undefined)?.isDate ?? false,
		start: readTime(event, "dtstart"),
		end: readTime(event, "dtend"),
		recurrence:
			start && rule instanceof ICAL.Recur
				? recurrenceOf(rule, seriesStartOf(start))
				: null,
		guests: event.getAllProperties("attendee").map(readGuest),
		leavesOutDates: event.hasProperty("exdate"),
	};
};
