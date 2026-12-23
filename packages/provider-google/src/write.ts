import { calendarAddressOf, resolveTime } from "@remit/calendar-service";
import type {
	AccountProvider,
	EventField,
	RemoteWrite,
	RemoteWriteResult,
} from "@remit/mail-oauth-service";
import ICAL from "ical.js";
import { type CallGoogle, GoogleError, googleCaller } from "./call.js";
import type { GoogleEvent, GoogleGuest, GoogleTime } from "./event.js";
import { partOf, WRITE_ID } from "./part.js";
import { fromICalendar } from "./translate.js";

type Write<Kind extends RemoteWrite["kind"]> = Extract<
	RemoteWrite,
	{ kind: Kind }
>;

/** What a write sets. A null empties the field, and what isn't here stays as it is. */
type Fields = Record<string, unknown>;

/** What Google also holds of an event, and a new one can take over. */
const TAKEN_OVER = [
	"visibility",
	"attachments",
	"colorId",
	"reminders",
	"guestsCanInviteOthers",
	"guestsCanModify",
	"guestsCanSeeOtherGuests",
] as const;

/** A 403 for one of these says nothing about the change itself. */
const NOT_ABOUT_THE_CHANGE = [
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"quotaExceeded",
	"dailyLimitExceeded",
	"accessNotConfigured",
	"insufficientPermissions",
];

const refused = (reason: string): RemoteWriteResult => ({
	kind: "Refused",
	reason,
});

/** Google takes "cancelled" as a delete, and only a delete may take an event away. */
const CALLED_OFF = refused(
	"Google deletes an event that is called off. Delete it instead.",
);

const writtenBy = (writeId: string): Fields => ({
	extendedProperties: { private: { [WRITE_ID]: writeId } },
});

/** A patch merges a time into the one that is there, so what that has more is taken out. */
const timeFields = (
	next: GoogleTime | undefined,
	current: GoogleTime = {},
): Fields | null =>
	next
		? {
				...Object.fromEntries(Object.keys(current).map((name) => [name, null])),
				...next,
			}
		: null;

/** Remit can end a series at a time without a zone, and Google wants that one in UTC. */
const endInUtc = (line: string, { dateTime, timeZone }: GoogleTime): string => {
	const property = ICAL.Property.fromString(line);
	const rule = property.getFirstValue();
	if (
		!(rule instanceof ICAL.Recur) ||
		!rule.until ||
		rule.until.isDate ||
		rule.until.zone === ICAL.Timezone.utcTimezone ||
		dateTime === undefined
	) {
		return line;
	}
	const { instantMs } = resolveTime(rule.until, timeZone ?? "", "");
	rule.until = ICAL.Time.fromJSDate(new Date(instantMs), true);
	property.setValue(rule);
	return property.toICALString();
};

/** Null without a rule or a date, because then the left-out dates belong to nothing. */
const recurrenceOf = ({
	recurrence = [],
	start = {},
}: GoogleEvent): string[] | null =>
	recurrence.some((line) => /^(RRULE|RDATE)/i.test(line))
		? recurrence.map((line) => endInUtc(line, start))
		: null;

const isGuest =
	(email: string, calendarId: string) =>
	(guest: GoogleGuest): boolean =>
		// Google can know the person by another address than the calendar's.
		calendarAddressOf(guest.self ? calendarId : guest.email) ===
		calendarAddressOf(email);

/**
 * Google's own list with only these guests changed. Everybody else stays, and
 * so does what Google says of them.
 */
const guestFields = (
	changed: string[],
	mine: GoogleEvent,
	current: GoogleEvent,
	calendarId: string,
): Fields => {
	const guests = [...(current.attendees ?? [])];
	for (const email of changed) {
		const matches = isGuest(email, calendarId);
		const wanted = mine.attendees?.find(matches);
		const index = guests.findIndex(matches);
		if (index < 0) {
			if (wanted) guests.push(wanted);
		} else if (wanted) {
			const { responseStatus = "needsAction" } = wanted;
			guests[index] = { ...guests[index], responseStatus };
		} else {
			guests.splice(index, 1);
		}
	}
	return {
		attendees: guests.length > 0 ? guests : null,
		// Then Google changes the person's own answer and leaves the others alone.
		...(current.attendeesOmitted && { attendeesOmitted: true }),
	};
};

const fieldOf = (
	kind: Exclude<EventField["kind"], "Guest">,
	mine: GoogleEvent,
	current: GoogleEvent,
): Fields => {
	switch (kind) {
		case "Summary":
			return { summary: mine.summary || null };
		case "Description":
			return { description: mine.description || null };
		case "Location":
			return { location: mine.location || null };
		case "Start":
			return { start: timeFields(mine.start, current.start) };
		case "End":
			return { end: timeFields(mine.end, current.end) };
		case "RecurrenceRule":
			return { recurrence: recurrenceOf(mine) };
		case "Status":
			return { status: mine.status ?? "confirmed" };
		case "Transparency":
			return { transparency: mine.transparency ?? "opaque" };
	}
};

const newEvent = (mine: GoogleEvent): Fields => {
	const { createRequest: _, ...meeting } = mine.conferenceData ?? {};
	return {
		summary: mine.summary,
		description: mine.description,
		location: mine.location,
		start: mine.start,
		end: mine.end,
		recurrence: recurrenceOf(mine) ?? undefined,
		status: mine.status,
		transparency: mine.transparency,
		...Object.fromEntries(TAKEN_OVER.map((name) => [name, mine[name]])),
		...(meeting.entryPoints && { conferenceData: meeting }),
	};
};

/** Google's own id, because a date of a series has another one than its series. */
const idOf = (original: unknown): string => {
	const { id } = original as GoogleEvent;
	if (!id) throw new Error("an event of Google's without an id");
	return id;
};

const create = async (
	call: CallGoogle,
	token: string,
	{ writeId, at, icalData }: Write<"Create">,
): Promise<RemoteWriteResult> => {
	const fields = newEvent(fromICalendar(icalData));
	if (fields.status === "cancelled") return CALLED_OFF;
	const made = await call<GoogleEvent>(token, {
		method: "POST",
		path: ["calendars", at.calendarId, "events"],
		query: {
			sendUpdates: "none",
			supportsAttachments: "true",
			conferenceDataVersion: "1",
		},
		body: { ...fields, id: at.eventId, ...writtenBy(writeId) },
	});
	return { kind: "Written", part: partOf(made, at) };
};

const save = async (
	call: CallGoogle,
	token: string,
	{ writeId, read, icalData, changed }: Write<"Save">,
): Promise<RemoteWriteResult> => {
	const { calendarId } = read.at;
	const current = read.original as GoogleEvent;
	const mine = fromICalendar(icalData);
	const fields: Fields = {};
	const guests: string[] = [];
	for (const field of changed) {
		if (field.kind === "Guest") guests.push(field.email);
		else Object.assign(fields, fieldOf(field.kind, mine, current));
	}
	if (fields.status === "cancelled") return CALLED_OFF;
	if (guests.length > 0) {
		const own = isGuest(calendarId, calendarId);
		if (current.attendeesOmitted && !guests.every((email) => own({ email }))) {
			return refused(
				"Google doesn't show every guest of this event, so Remit can't change the guest list.",
			);
		}
		Object.assign(fields, guestFields(guests, mine, current, calendarId));
	}
	const saved = await call<GoogleEvent>(token, {
		method: "PATCH",
		path: ["calendars", calendarId, "events", idOf(current)],
		query: { sendUpdates: "all" },
		body: { ...fields, ...writtenBy(writeId) },
		ifMatch: read.version,
	});
	return { kind: "Written", part: partOf(saved, read.at) };
};

const remove = async (
	call: CallGoogle,
	token: string,
	{ read }: Write<"Delete">,
): Promise<RemoteWriteResult> => {
	await call(token, {
		method: "DELETE",
		path: ["calendars", read.at.calendarId, "events", idOf(read.original)],
		query: { sendUpdates: "all" },
		ifMatch: read.version,
	});
	return { kind: "Gone" };
};

/** "Not found" can be the event, or a calendar the person can't open any more. */
const eventIsGone = (
	call: CallGoogle,
	token: string,
	calendarId: string,
): Promise<boolean> =>
	call(token, {
		path: ["calendars", calendarId, "events"],
		query: { maxResults: "1" },
	}).then(
		() => true,
		(error: unknown) => {
			if (error instanceof GoogleError && error.status === 404) return false;
			throw error;
		},
	);

/** What a refusal means for the change. Throws when it doesn't settle that. */
const resultOf = async (
	call: CallGoogle,
	token: string,
	calendarId: string,
	error: unknown,
): Promise<RemoteWriteResult> => {
	if (!(error instanceof GoogleError)) throw error;
	const { status, reason, explanation } = error;
	if (status === 412) return { kind: "Stale" };
	if (status === 410) return { kind: "Gone" };
	if (status === 409 && reason === "duplicate") return { kind: "AlreadyThere" };
	if (status === 404) {
		return (await eventIsGone(call, token, calendarId))
			? { kind: "Gone" }
			: refused("You can't open this calendar at Google any more.");
	}
	if (reason === "requiredAccessLevel") {
		return refused("You can still look at this calendar, but not change it.");
	}
	if (
		status === 400 ||
		(status === 403 && !NOT_ABOUT_THE_CHANGE.includes(reason))
	) {
		return refused(`Google said: ${explanation}`);
	}
	throw error;
};

const send = (
	call: CallGoogle,
	token: string,
	write: RemoteWrite,
): Promise<RemoteWriteResult> => {
	if (write.kind === "Create") return create(call, token, write);
	return write.kind === "Save"
		? save(call, token, write)
		: remove(call, token, write);
};

/**
 * The writing half of Google's calendar part.
 *
 * `write` sends one request that changes something, and never repeats it. A
 * delete that lands gives `Gone`, because then there is no part left. Every
 * other answer that leaves the change open throws: no answer, too busy, or a
 * token that doesn't count.
 */
export const googleCalendarWriter = (
	api?: string,
): Pick<NonNullable<AccountProvider["calendar"]>, "write" | "newEventId"> => {
	const call = googleCaller(api);
	return {
		write: async (token, write) => {
			if (write.kind !== "Create" && write.read.state === "Cancelled") {
				return { kind: "Gone" };
			}
			const { calendarId } = write.kind === "Create" ? write.at : write.read.at;
			return send(call, token, write).catch((error: unknown) =>
				resultOf(call, token, calendarId, error),
			);
		},
		// Google takes the letters a to v and digits.
		newEventId: () => crypto.randomUUID().replaceAll("-", ""),
	};
};
