import { isDeepStrictEqual } from "node:util";
import { ApiError, notCovered } from "./errors.js";
import { datesOf } from "./recurrence.js";
import { instantOf, millisOf, wallTime, withOffset } from "./time.js";
import type { Attendee, EventFields, EventTime } from "./types.js";

/** Google ignores the fields of an event that are in neither list. */
const WRITABLE = [
	"summary",
	"description",
	"location",
	"status",
	"start",
	"end",
	"recurrence",
	"attendees",
	"iCalUID",
	"sequence",
	"transparency",
	"visibility",
	"colorId",
	"eventType",
	"reminders",
	"source",
	"attachments",
	"conferenceData",
	"extendedProperties",
	"anyoneCanAddSelf",
	"guestsCanInviteOthers",
	"guestsCanModify",
	"guestsCanSeeOtherGuests",
] as const satisfies (keyof EventFields)[];

/** A write can set these at Google, and here it can't. */
const NOT_COVERED = [
	"attendeesOmitted",
	"birthdayProperties",
	"eventLabelId",
	"focusTimeProperties",
	"outOfOfficeProperties",
	"privateCopy",
	"workingLocationProperties",
];

/** Only the organiser can change these, and what they are when nobody set them. */
const ORGANISER_ONLY = {
	guestsCanInviteOthers: true,
	guestsCanModify: false,
	guestsCanSeeOtherGuests: true,
} satisfies EventFields;

/** Belongs to one copy of the event, so no guest hears of it. */
const OF_ONE_COPY = [
	"reminders",
	"colorId",
	"transparency",
	"sequence",
	"attendees",
	"extendedProperties",
];

const PROPERTY_KEY_LIMIT = 44;
const PROPERTY_VALUE_LIMIT = 1024;

export const same: (a: unknown, b: unknown) => boolean = isDeepStrictEqual;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const writable = (body: object): EventFields => {
	const refused = NOT_COVERED.find((name) => name in body);
	if (refused) throw notCovered(`${refused} in a write`);
	return Object.fromEntries(
		Object.entries(body).filter(([name]) =>
			(WRITABLE as readonly string[]).includes(name),
		),
	);
};

/** A patch replaces what it names, merges objects, and takes out what it sets to null. */
export const patched = (current: object, patch: object): EventFields => {
	const next: Record<string, unknown> = { ...current };
	for (const [name, value] of Object.entries(patch)) {
		if (value === null) delete next[name];
		else if (isObject(value)) {
			next[name] = patched(isObject(next[name]) ? next[name] : {}, value);
		} else next[name] = value;
	}
	return next;
};

const invalid = (message: string, location?: string) =>
	new ApiError(400, "invalid", message, "global", location);

const checkedTime = (
	time: EventTime | undefined,
	name: string,
	zone: string,
): EventTime => {
	if (!time?.date && !time?.dateTime) {
		throw new ApiError(400, "required", `Missing ${name} time.`);
	}
	const { date, dateTime, timeZone } = time;
	if (date && dateTime) throw invalid(`Invalid ${name} time.`);
	try {
		if (date) return { date: new Date(date).toISOString().slice(0, 10) };
		const instant = instantOf(dateTime ?? "", timeZone ?? zone);
		// Throws on a zone that doesn't exist, which an offset would hide.
		wallTime(instant, timeZone ?? zone);
		return {
			dateTime: withOffset(instant, zone),
			...(timeZone && { timeZone }),
		};
	} catch (error) {
		throw invalid(`Invalid ${name} time. ${error}`);
	}
};

const checkedProperties = (properties: Record<string, string> = {}) =>
	Object.fromEntries(
		Object.entries(properties)
			.filter(([key]) => key.length <= PROPERTY_KEY_LIMIT)
			.map(([key, value]) => [
				key,
				String(value).slice(0, PROPERTY_VALUE_LIMIT),
			]),
	);

const checkedAttendee = (
	{ organizer: _organizer, self: _self, ...attendee }: Attendee,
	fields: EventFields,
	self: string,
): Attendee => {
	if (!attendee.email?.includes("@")) {
		throw invalid("Invalid attendee email.", "attendees");
	}
	return {
		responseStatus: "needsAction",
		...attendee,
		...(attendee.email === fields.organizer?.email && { organizer: true }),
		...(attendee.email === self && { self: true }),
	};
};

/** What Google keeps of the fields of a write, or the refusal of it. */
export const checked = (
	fields: EventFields,
	calendar: { id: string; timeZone: string },
): EventFields => {
	const start = checkedTime(fields.start, "start", calendar.timeZone);
	const end = checkedTime(fields.end, "end", calendar.timeZone);
	if (Boolean(start.date) !== Boolean(end.date)) {
		throw invalid("The start and end must both be a date or both be a time.");
	}
	if (millisOf(end) < millisOf(start)) {
		throw new ApiError(
			400,
			"timeRangeEmpty",
			"The specified time range is empty.",
			"calendar",
		);
	}
	const { recurrence, attendees, extendedProperties, ...others } = fields;
	if (recurrence?.length) {
		if (start.dateTime && !start.timeZone) {
			throw new ApiError(
				400,
				"required",
				"Missing time zone definition for start time.",
			);
		}
		try {
			datesOf(start, recurrence, calendar.timeZone).next();
		} catch (error) {
			throw invalid(`Invalid recurrence rule. ${error}`, "recurrence");
		}
	}
	return {
		...others,
		start,
		end,
		...(recurrence?.length && { recurrence }),
		...(attendees?.length && {
			attendees: attendees.map((attendee) =>
				checkedAttendee(attendee, fields, calendar.id),
			),
		}),
		...(extendedProperties && {
			extendedProperties: {
				...(extendedProperties.private && {
					private: checkedProperties(extendedProperties.private),
				}),
				...(extendedProperties.shared && {
					shared: checkedProperties(extendedProperties.shared),
				}),
			},
		}),
	};
};

/** Refuses a guest who changes what only the organiser decides. */
export const refuseGuestSettings = (
	before: EventFields,
	after: EventFields,
) => {
	for (const [name, byDefault] of Object.entries(ORGANISER_ONLY)) {
		const setting = name as keyof typeof ORGANISER_ONLY;
		if ((before[setting] ?? byDefault) !== (after[setting] ?? byDefault)) {
			throw new ApiError(
				403,
				"forbiddenForNonOrganizer",
				"Shared properties can only be changed by the organizer of the event.",
				"calendar",
			);
		}
	}
};

export const isLive = (event?: EventFields): event is EventFields =>
	event !== undefined && event.status !== "cancelled";

/** The part of an event that its guests share, without their answers. */
export const sharedPart = (event: EventFields) => ({
	fields: Object.fromEntries(
		Object.entries(writable(event)).filter(
			([name]) => !OF_ONE_COPY.includes(name),
		),
	),
	properties: event.extendedProperties?.shared ?? {},
	guests: (event.attendees ?? []).map(({ email }) => email),
});
