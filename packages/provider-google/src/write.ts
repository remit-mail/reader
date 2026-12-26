import { calendarAddressOf } from "@remit/calendar-service";
import type {
	AccountProvider,
	EventField,
	RemotePart,
	RemoteWrite,
	RemoteWriteResult,
	WriteSignature,
} from "@remit/mail-oauth-service";
import { type CallGoogle, GoogleError, googleCaller } from "./call.js";
import type { GoogleEvent, GoogleGuest, GoogleTime } from "./event.js";
import { partOf, WRITE_ID, writtenByOf } from "./part.js";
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

/** A new event has no guests yet, so nobody hears of it. */
const NEW_EVENT = {
	sendUpdates: "none",
	supportsAttachments: "true",
	conferenceDataVersion: "1",
};

const marksOf = ({ writer, writeId }: WriteSignature): Fields => ({
	[`${WRITE_ID}${writer}`]: writeId,
});

const writtenBy = (signature: WriteSignature): Fields => ({
	extendedProperties: { private: marksOf(signature) },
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

/** Null without a rule or a date, because then the left-out dates belong to nothing. */
const recurrenceOf = ({ recurrence = [] }: GoogleEvent): string[] | null =>
	recurrence.some((line) => /^(RRULE|RDATE)/i.test(line)) ? recurrence : null;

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

/**
 * Makes a new event out of a deleted one with the same id. Google takes no
 * second event with that id, and says to update the one that has it. The whole
 * event is replaced, so nothing of the deleted one stays, its guests neither.
 *
 * A series could get back the dates that once differed from it, with guests of
 * their own, so a series isn't brought back.
 */
const bringBack = async (
	call: CallGoogle,
	token: string,
	deleted: RemotePart,
	fields: Fields,
	signature: WriteSignature,
): Promise<RemoteWriteResult> => {
	const current = deleted.original as GoogleEvent;
	if (current.recurrence || fields.recurrence) return { kind: "Gone" };
	const { extendedProperties: marks } = current;
	const made = await call<GoogleEvent>(token, {
		method: "PUT",
		path: ["calendars", deleted.at.calendarId, "events", idOf(current)],
		query: NEW_EVENT,
		body: {
			...fields,
			status: fields.status ?? "confirmed",
			// A lower one than the cancellation had counts as outdated to a guest.
			sequence: current.sequence,
			extendedProperties: {
				private: { ...marks?.private, ...marksOf(signature) },
			},
		},
		ifMatch: deleted.version,
	});
	return { kind: "Written", part: partOf(made, deleted.at) };
};

const create = async (
	call: CallGoogle,
	token: string,
	{ at, icalData, deleted, ...signature }: Write<"Create">,
): Promise<RemoteWriteResult> => {
	const fields = newEvent(fromICalendar(icalData));
	if (fields.status === "cancelled") return CALLED_OFF;
	if (deleted) return bringBack(call, token, deleted, fields, signature);
	const made = await call<GoogleEvent>(token, {
		method: "POST",
		path: ["calendars", at.calendarId, "events"],
		query: NEW_EVENT,
		body: { ...fields, id: at.eventId, ...writtenBy(signature) },
	});
	return { kind: "Written", part: partOf(made, at) };
};

const save = async (
	call: CallGoogle,
	token: string,
	{ read, icalData, changed, ...signature }: Write<"Save">,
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
		const answers =
			guests.every((email) => own({ email })) && mine.attendees?.some(own);
		if (current.attendeesOmitted && !answers) {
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
		body: { ...fields, ...writtenBy(signature) },
		ifMatch: read.version,
	});
	return { kind: "Written", part: partOf(saved, read.at) };
};

/** Not a DELETE: that takes no write id along. To Google "cancelled" is deleted. */
const remove = async (
	call: CallGoogle,
	token: string,
	{ read, ...signature }: Write<"Delete">,
): Promise<RemoteWriteResult> => {
	await call(token, {
		method: "PATCH",
		path: ["calendars", read.at.calendarId, "events", idOf(read.original)],
		query: { sendUpdates: "all" },
		body: { status: "cancelled", ...writtenBy(signature) },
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
			if (error instanceof GoogleError && error.reason === "notFound") {
				return false;
			}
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
	// Without a reason it can come from a server on the way, not from Google.
	if (!(error instanceof GoogleError) || error.reason === "") throw error;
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
 *
 * A new event gets the id in its address. Sent again with that id it gives
 * `AlreadyThere`, so there is never a second one.
 */
export const googleCalendarWriter = (
	call = googleCaller(),
): Pick<NonNullable<AccountProvider["calendar"]>, "write" | "writtenByOf"> => ({
	writtenByOf: (icalData) => writtenByOf(fromICalendar(icalData)),
	write: async (token, write) => {
		if (write.kind !== "Create" && write.read.state === "Cancelled") {
			return { kind: "Gone" };
		}
		const { calendarId } = write.kind === "Create" ? write.at : write.read.at;
		return send(call, token, write).catch((error: unknown) =>
			resultOf(call, token, calendarId, error),
		);
	},
});
