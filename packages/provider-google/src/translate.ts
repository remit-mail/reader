import {
	CALENDAR_PRODID,
	PROVIDER_EVENT_PROPERTY,
	resolveTime,
	serializeCalendar,
	toUtcIso,
} from "@remit/calendar-service";
import ICAL from "ical.js";
import type { GoogleEvent, GoogleGuest, GoogleTime } from "./event.js";
import { showsTwice, timeZoneDefinition, wallSeconds } from "./time-zone.js";

/** What Google's own iCalendar uses for an organizer without an address. */
const NO_ADDRESS = "unknownorganizer@calendar.google.com";

/** On a time: Google's zone, where TZID can't hold it. Empty when Google gave none. */
const ZONE_PARAMETER = "x-remit-timezone";

/** On a guest: what Google says of them and iCalendar has no place for. */
const GUEST_PARAMETER = "x-remit-guest";

const TEXTS = [
	["iCalUID", "uid"],
	["summary", "summary"],
	["description", "description"],
	["location", "location"],
] as const;

/** Words that differ between the two only in capitals. */
const WORDS = [
	["status", "status"],
	["transparency", "transp"],
	["visibility", "class"],
] as const;

const RECURRENCE = ["rrule", "exrule", "rdate", "exdate"];

/** iCalendar text has one kind of line break and no other control character. */
const plain = (text: string): string =>
	text
		.replace(/\r\n?/g, "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5545 TEXT excludes CONTROL.
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");

/** An object without the fields that are undefined, which JSON doesn't have. */
const defined = <T extends object>(fields: T): T =>
	Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined),
	) as T;

const secondsOf = (dateTime: string): number =>
	Math.floor(Date.parse(dateTime) / 1000);

const timeFrom = (
	seconds: number,
	zone = ICAL.Timezone.localTimezone,
): ICAL.Time => {
	const at = new Date(seconds * 1000);
	return ICAL.Time.fromData(
		{
			year: at.getUTCFullYear(),
			month: at.getUTCMonth() + 1,
			day: at.getUTCDate(),
			hour: at.getUTCHours(),
			minute: at.getUTCMinutes(),
			second: at.getUTCSeconds(),
			isDate: false,
		},
		zone,
	);
};

const timeProperty = (
	name: string,
	{ date, dateTime = "", timeZone }: GoogleTime,
	/** Follows the clock of its series, also where that shows a time twice. */
	recurs: boolean,
): ICAL.Property => {
	const property = new ICAL.Property(name);
	if (date !== undefined) {
		property.setValue(ICAL.Time.fromDateString(date));
		if (timeZone !== undefined) property.setParameter(ZONE_PARAMETER, timeZone);
		return property;
	}
	const seconds = secondsOf(dateTime);
	if (
		timeZone !== undefined &&
		timeZone !== "UTC" &&
		(recurs || !showsTwice(timeZone, seconds))
	) {
		property.setValue(timeFrom(wallSeconds(timeZone, seconds)));
		property.setParameter("tzid", timeZone);
		return property;
	}
	property.setValue(timeFrom(seconds, ICAL.Timezone.utcTimezone));
	if (timeZone !== "UTC") property.setParameter(ZONE_PARAMETER, timeZone ?? "");
	return property;
};

const parameterOf = (
	property: ICAL.Property,
	name: string,
): string | undefined => {
	const value = property.getParameter(name);
	return typeof value === "string" ? value : undefined;
};

const readTime = (
	event: ICAL.Component,
	name: string,
): GoogleTime | undefined => {
	const property = event.getFirstProperty(name);
	const time = property?.getFirstValue();
	if (!property || !(time instanceof ICAL.Time)) return undefined;
	const zone = parameterOf(property, ZONE_PARAMETER);
	if (time.isDate) return defined({ date: time.toString(), timeZone: zone });
	const tzid = parameterOf(property, "tzid") ?? "";
	const { isoOffset, certainty } = resolveTime(time, tzid, "");
	if (certainty !== "Explicit") {
		throw new Error(`no such time zone for ${name}: "${tzid}"`);
	}
	return defined({
		dateTime: isoOffset,
		timeZone: (zone ?? (tzid || "UTC")) || undefined,
	});
};

const guestProperty = (
	guest: GoogleGuest,
	calendarId: string,
): ICAL.Property => {
	const property = new ICAL.Property("attendee");
	property.setValue(`mailto:${guest.self ? calendarId : (guest.email ?? "")}`);
	const parameters = {
		cn: guest.displayName && plain(guest.displayName),
		cutype: guest.resource && "RESOURCE",
		role: guest.optional ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT",
		partstat:
			guest.responseStatus === "needsAction"
				? "NEEDS-ACTION"
				: guest.responseStatus?.toUpperCase(),
		"x-num-guests": guest.additionalGuests && String(guest.additionalGuests),
		"x-response-comment": guest.comment && plain(guest.comment),
	};
	for (const [name, value] of Object.entries(parameters)) {
		if (value) property.setParameter(name, value);
	}
	// Read back from text, because ical.js reads some names with a backslash wrong.
	const read = readGuest(ICAL.Property.fromString(property.toICALString()));
	const rest = Object.entries(guest).filter(
		([field, value]) => read[field] !== value,
	);
	if (rest.length > 0) {
		property.setParameter(
			GUEST_PARAMETER,
			encodeURIComponent(JSON.stringify(Object.fromEntries(rest))),
		);
	}
	return property;
};

const readGuest = (property: ICAL.Property): GoogleGuest => {
	const partstat = parameterOf(property, "partstat");
	const guests = parameterOf(property, "x-num-guests");
	const rest = parameterOf(property, GUEST_PARAMETER);
	return {
		...defined({
			email:
				String(property.getFirstValue()).replace(/^mailto:/i, "") || undefined,
			displayName: parameterOf(property, "cn"),
			responseStatus:
				partstat === "NEEDS-ACTION" ? "needsAction" : partstat?.toLowerCase(),
			comment: parameterOf(property, "x-response-comment"),
			optional:
				parameterOf(property, "role") === "OPT-PARTICIPANT" || undefined,
			resource: parameterOf(property, "cutype") === "RESOURCE" || undefined,
			additionalGuests: guests === undefined ? undefined : Number(guests),
		}),
		...(rest && JSON.parse(decodeURIComponent(rest))),
	};
};

/** Every way into the meeting, so a screen finds the link without Google's fields. */
const conferenceProperties = (event: GoogleEvent): ICAL.Property[] => {
	const entries = event.conferenceData?.entryPoints ?? [
		{ entryPointType: "video", uri: event.hangoutLink },
	];
	return entries.flatMap(({ entryPointType, uri, label }) => {
		if (!uri) return [];
		const property = new ICAL.Property("conference");
		property.resetType("uri");
		property.setValue(uri);
		if (entryPointType === "video" || entryPointType === "phone") {
			property.setParameter("feature", entryPointType.toUpperCase());
		}
		if (label) property.setParameter("label", plain(label));
		return [property];
	});
};

/** The calendar itself when it organises the event, whatever address Google has for it. */
const organizerProperty = (
	{ self, email, displayName }: NonNullable<GoogleEvent["organizer"]>,
	calendarId: string,
): ICAL.Property => {
	const property = new ICAL.Property("organizer");
	property.setValue(`mailto:${self ? calendarId : (email ?? NO_ADDRESS)}`);
	if (displayName) property.setParameter("cn", plain(displayName));
	return property;
};

const readEvent = (event: ICAL.Component): GoogleEvent => {
	const text = (name: string): string | undefined =>
		event.getFirstPropertyValue(name)?.toString();
	const recurrence = event
		.getAllProperties()
		.filter(({ name }) => RECURRENCE.includes(name))
		.map((property) => property.toICALString());
	const guests = event.getAllProperties("attendee").map(readGuest);
	const sequence = event.getFirstPropertyValue("sequence");
	return defined({
		...Object.fromEntries(TEXTS.map(([field, name]) => [field, text(name)])),
		...Object.fromEntries(
			WORDS.map(([field, name]) => [field, text(name)?.toLowerCase()]),
		),
		sequence: typeof sequence === "number" ? sequence : undefined,
		start: readTime(event, "dtstart"),
		end: readTime(event, "dtend"),
		originalStartTime: readTime(event, "recurrence-id"),
		recurrence: recurrence.length > 0 ? recurrence : undefined,
		attendees: guests.length > 0 ? guests : undefined,
	});
};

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

/** One part of an event, as remit stores it. */
export interface TranslatedPart {
	state: "Present" | "Cancelled";
	/**
	 * Which date of the series this is: `2026-03-10T09:00:00Z`, or `2026-03-10`
	 * when the series is all-day. Empty for a single event or a whole series.
	 */
	recurrenceId: string;
	icalData: string;
}

/**
 * One event of Google's as iCalendar.
 *
 * What iCalendar has a place for goes there, so remit can show and change it.
 * Every other field goes along unread in one property of its own.
 *
 * `calendarId` is the calendar's real id, never `primary`. `withoutSeries` is
 * for a date of somebody else's series that came alone: it becomes an event of
 * its own.
 *
 * Throws at a time zone or a repeat rule that can't be read.
 */
export const toICalendar = (
	event: GoogleEvent,
	calendarId: string,
	{ withoutSeries = false } = {},
): TranslatedPart => {
	const calendar = new ICAL.Component("vcalendar");
	calendar.addPropertyWithValue("version", "2.0");
	calendar.addPropertyWithValue("prodid", CALENDAR_PRODID);
	const vevent = new ICAL.Component("vevent");
	calendar.addSubcomponent(vevent);

	for (const [field, name] of TEXTS) {
		const value = event[field];
		if (value !== undefined) vevent.addPropertyWithValue(name, plain(value));
	}
	for (const [field, name] of WORDS) {
		const value = event[field];
		// An unknown CLASS reads as private.
		if (value !== undefined && value !== "default") {
			vevent.addPropertyWithValue(name, value.toUpperCase());
		}
	}
	if (event.sequence !== undefined) {
		vevent.addPropertyWithValue("sequence", event.sequence);
	}
	if (event.updated !== undefined) {
		vevent.addPropertyWithValue(
			"dtstamp",
			timeFrom(secondsOf(event.updated), ICAL.Timezone.utcTimezone),
		);
	}

	const recurrence = event.recurrence ?? [];
	const recurs = recurrence.length > 0;
	const slot = withoutSeries ? undefined : event.originalStartTime;
	if (slot) vevent.addProperty(timeProperty("recurrence-id", slot, true));
	if (event.start) {
		vevent.addProperty(timeProperty("dtstart", event.start, recurs));
	}
	if (event.end) vevent.addProperty(timeProperty("dtend", event.end, recurs));
	for (const line of recurrence) {
		vevent.addProperty(ICAL.Property.fromString(line));
	}

	if (event.organizer) {
		vevent.addProperty(organizerProperty(event.organizer, calendarId));
	}
	for (const guest of event.attendees ?? []) {
		vevent.addProperty(guestProperty(guest, calendarId));
	}
	for (const property of conferenceProperties(event)) {
		vevent.addProperty(property);
	}

	const zones = new Set(
		vevent
			.getAllProperties()
			.flatMap((property) => parameterOf(property, "tzid") ?? []),
	);
	for (const zone of zones) calendar.addSubcomponent(timeZoneDefinition(zone));

	const read = readEvent(onlyEvent(serializeCalendar(calendar)));
	const rest = Object.entries(event).filter(([field]) => !(field in read));
	vevent.addPropertyWithValue(
		PROVIDER_EVENT_PROPERTY,
		JSON.stringify(Object.fromEntries(rest)),
	);

	return {
		state: event.status === "cancelled" ? "Cancelled" : "Present",
		recurrenceId: slot
			? (slot.date ?? toUtcIso(Date.parse(slot.dateTime ?? "")))
			: "",
		icalData: serializeCalendar(calendar),
	};
};

/**
 * One part of an event as Google's own fields, read-only ones included. A field
 * the person emptied is absent.
 *
 * Throws at a time without a zone.
 */
export const fromICalendar = (icalData: string): GoogleEvent => {
	const event = onlyEvent(icalData);
	const rest = event.getFirstPropertyValue(PROVIDER_EVENT_PROPERTY);
	return {
		...(typeof rest === "string" && JSON.parse(rest)),
		...readEvent(event),
	};
};
