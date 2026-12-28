import { calendarAddressOf } from "@remit/calendar-service";
import {
	AccessTokenRefusedError,
	type AccountProvider,
	AnswerLostError,
	type PartAddress,
	type RemotePart,
	type RemoteSave,
	type RemoteSaveResult,
} from "@remit/mail-oauth-service";
import { GoogleError, type GoogleRequest, googleCaller } from "./call.js";
import type { GoogleEvent, GoogleGuest, GoogleTime } from "./event.js";
import { partOf } from "./part.js";
import type { GoogleReader } from "./read.js";
import { fromICalendar } from "./translate.js";

/** What a write sets. A null empties the field, and what isn't here stays as it is. */
type Fields = Record<string, unknown>;

/** A 403 for one of these says nothing about the change itself. */
const NOT_ABOUT_THE_CHANGE = [
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"quotaExceeded",
	"dailyLimitExceeded",
	"accessNotConfigured",
	"insufficientPermissions",
];

const refused = (reason: string): RemoteSaveResult => ({
	kind: "Refused",
	reason,
});

const CHANGED = refused("This event also changed at Google.");

/** A patch merges a time into the one that is there, so what that has more is taken out. */
const timeFields = (
	next: GoogleTime | undefined,
	current: GoogleTime = {},
): Fields | undefined =>
	next && {
		...Object.fromEntries(Object.keys(current).map((name) => [name, null])),
		...next,
	};

/** Null without a rule or a date, because then the left-out dates belong to nothing. */
const recurrenceOf = ({ recurrence = [] }: GoogleEvent): string[] | null =>
	recurrence.some((line) => /^(RRULE|RDATE)/i.test(line)) ? recurrence : null;

/** Google can know the person by another address than the calendar's. */
const addressOf = (guest: GoogleGuest, calendarId: string): string =>
	calendarAddressOf(guest.self ? calendarId : guest.email);

/**
 * What a person can change of an event, to compare. The times and the rule count
 * as one, and each guest counts alone. Of the other guests it only says that they
 * are there, because their answers are theirs.
 */
const valuesOf = (
	event: GoogleEvent,
	calendarId: string,
): Map<string, string> => {
	const own = calendarAddressOf(calendarId);
	const rules = (event.recurrence ?? []).filter(
		(line) => !/^EXDATE/i.test(line),
	);
	return new Map([
		["summary", event.summary ?? ""],
		["description", event.description ?? ""],
		["location", event.location ?? ""],
		["status", event.status ?? "confirmed"],
		["transparency", event.transparency ?? "opaque"],
		["when", JSON.stringify([event.start, event.end, rules.sort()])],
		...(event.attendees ?? []).map((guest): [string, string] => {
			const address = addressOf(guest, calendarId);
			const says = address === own ? guest.responseStatus : "";
			return [`guest ${address}`, says ?? ""];
		}),
	]);
};

const differing = (
	one: Map<string, string>,
	other: Map<string, string>,
): string[] =>
	[...new Set([...one.keys(), ...other.keys()])].filter(
		(name) => one.get(name) !== other.get(name),
	);

/** Google's own list with only these guests changed. Everybody else stays. */
const guestsWith = (
	changed: string[],
	mine: GoogleEvent,
	{ attendees = [] }: GoogleEvent,
	calendarId: string,
): GoogleGuest[] | null => {
	const isChanged = (guest: GoogleGuest) =>
		changed.includes(addressOf(guest, calendarId));
	const wanted = (mine.attendees ?? []).filter(isChanged);
	const find = (guests: GoogleGuest[], guest: GoogleGuest) =>
		guests.find(
			(one) => addressOf(one, calendarId) === addressOf(guest, calendarId),
		);
	const guests = [
		...attendees.flatMap((guest) => {
			if (!isChanged(guest)) return [guest];
			const next = find(wanted, guest);
			const { responseStatus = "needsAction" } = next ?? {};
			return next ? [{ ...guest, responseStatus }] : [];
		}),
		...wanted.filter((guest) => !find(attendees, guest)),
	];
	return guests.length > 0 ? guests : null;
};

/** A request for these fields of the person's version, over what Google has. */
const patchOf = (
	fields: string[],
	mine: GoogleEvent,
	current: GoogleEvent,
	calendarId: string,
): Fields => {
	const guests = fields
		.filter((name) => name.startsWith("guest "))
		.map((name) => name.slice("guest ".length));
	const texts = fields.filter(
		(name) => name !== "when" && !/^guest /.test(name),
	);
	return {
		...Object.fromEntries(texts.map((name) => [name, mine[name] || null])),
		...(fields.includes("status") && { status: mine.status ?? "confirmed" }),
		...(fields.includes("transparency") && {
			transparency: mine.transparency ?? "opaque",
		}),
		...(fields.includes("when") && {
			start: timeFields(mine.start, current.start),
			end: timeFields(mine.end, current.end),
			recurrence: current.recurringEventId ? undefined : recurrenceOf(mine),
		}),
		...(guests.length > 0 && {
			attendees: guestsWith(guests, mine, current, calendarId),
			// Then Google changes the person's own answer and leaves the others alone.
			...(current.attendeesOmitted && { attendeesOmitted: true }),
		}),
	};
};

/**
 * The writing half of Google's calendar part.
 *
 * It reads the event, sends what the person changed under the version it read,
 * and reads once more when somebody was first. Google mails the guests.
 */
export const googleCalendarWriter = (
	{ readPart, findInvitation }: GoogleReader,
	call = googleCaller(),
): Pick<NonNullable<AccountProvider["calendar"]>, "save"> => {
	/** Null when Google has another version by now. */
	const send = async (
		token: string,
		at: PartAddress,
		request: GoogleRequest,
	): Promise<RemoteSaveResult | null> => {
		try {
			const query = { sendUpdates: "all", supportsAttachments: "true" };
			const event = await call<GoogleEvent>(token, { ...request, query });
			return { kind: "Saved", part: partOf(event, at) };
		} catch (error) {
			if (error instanceof AccessTokenRefusedError) throw error;
			// Without a reason it can come from a server on the way, not from Google.
			if (
				!(error instanceof GoogleError) ||
				!error.reason ||
				error.status >= 500
			) {
				throw new AnswerLostError(error);
			}
			const { status, reason, explanation } = error;
			if (status === 412 || status === 404 || status === 410) return null;
			if (status === 409) return CHANGED;
			if (reason === "requiredAccessLevel") {
				return refused(
					"You can still look at this calendar, but not change it.",
				);
			}
			if (
				status === 429 ||
				(status === 403 && NOT_ABOUT_THE_CHANGE.includes(reason))
			) {
				throw error;
			}
			return refused(`Google said: ${explanation}`);
		}
	};

	const settle = async (
		token: string,
		{ at, was, icalData, sentBefore }: RemoteSave,
		onRead: (part: RemotePart | null) => void,
	): Promise<RemoteSaveResult> => {
		const mine = icalData === "" ? null : fromICalendar(icalData);
		const isInvitation = at.eventId === "";
		const isNew = was === "" && !isInvitation;
		const events = ["calendars", at.calendarId, "events"];
		if (mine && isNew && !sentBefore) {
			const { summary, description, location, start, end } = mine;
			const { status, transparency, attendees } = mine;
			const texts = { summary, description, location, status, transparency };
			const recurrence = recurrenceOf(mine) ?? undefined;
			const when = { start, end, recurrence };
			const body = { id: at.eventId, ...texts, ...when, attendees };
			return (
				(await send(token, at, { method: "POST", path: events, body })) ??
				refused("You can't open this calendar at Google any more.")
			);
		}
		for (let tries = 1; tries <= 2; tries += 1) {
			const theirs = isInvitation
				? await findInvitation(token, mine?.iCalUID ?? "")
				: await readPart(token, at);
			if (theirs?.state === "Unreadable") {
				return refused("Remit can't read this event at Google.");
			}
			onRead(theirs?.state === "Present" ? theirs : null);
			if (theirs?.state !== "Present") {
				if (isInvitation) {
					return refused(
						"Google doesn't have this invitation, so it can't pass your answer on.",
					);
				}
				if (mine) return refused("This event isn't at Google.");
				return { kind: "Saved", part: at.recurrenceId === "" ? null : theirs };
			}
			if (isNew && mine) return { kind: "Saved", part: theirs };

			const current = theirs.original as GoogleEvent;
			const has = valuesOf(fromICalendar(theirs.icalData), at.calendarId);
			let body: Fields = { status: "cancelled" };
			const own = `guest ${calendarAddressOf(at.calendarId)}`;
			// The first answer to an invitation starts from the open question.
			const before =
				was === ""
					? new Map(has).set(own, "needsAction")
					: valuesOf(fromICalendar(was), at.calendarId);
			if (mine) {
				const wants = valuesOf(mine, at.calendarId);
				const changed = isInvitation ? [own] : differing(before, wants);
				const left = changed.filter(
					(name) => has.get(name) !== wants.get(name),
				);
				if (left.length === 0) return { kind: "Saved", part: theirs };
				if (isInvitation && !has.has(own)) {
					return refused(
						"You aren't on the guest list of this event at Google, so Remit can't pass your answer on.",
					);
				}
				if (left.some((name) => has.get(name) !== before.get(name))) {
					return CHANGED;
				}
				if (wants.get("status") === "cancelled") {
					return refused(
						"Google deletes an event that is called off. Delete it instead.",
					);
				}
				if (
					current.attendeesOmitted &&
					left.some((name) => name.startsWith("guest ") && name !== own)
				) {
					return refused(
						"Google doesn't show every guest of this event, so Remit can't change the guest list.",
					);
				}
				body = patchOf(left, mine, current, at.calendarId);
			} else if (differing(before, has).length > 0) {
				return CHANGED;
			}
			if (sentBefore) {
				return refused("Google didn't answer, and your change isn't there.");
			}
			const sent = await send(token, theirs.at, {
				method: "PATCH",
				path: [...events, String(current.id)],
				body,
				ifMatch: theirs.version,
			});
			if (sent) return sent;
		}
		return CHANGED;
	};

	return {
		save: async (token, change) => {
			const seen: { part?: RemotePart | null } = {};
			const result = await settle(token, change, (part) => {
				seen.part = part;
			});
			return result.kind === "Refused" ? { ...result, ...seen } : result;
		},
	};
};
