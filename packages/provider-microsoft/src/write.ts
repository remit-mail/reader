import { calendarAddressOf, differing } from "@remit/calendar-service";
import {
	AccessTokenRefusedError,
	type AccountProvider,
	AnswerLostError,
	type PartAddress,
	type RemotePart,
	type RemoteSave,
	type RemoteSaveResult,
} from "@remit/mail-oauth-service";
import {
	MicrosoftError,
	type MicrosoftRequest,
	microsoftCaller,
} from "./call.js";
import type { EventFields, MicrosoftEvent, MicrosoftGuest } from "./event.js";
import {
	cancelledPart,
	type FoundPart,
	type MicrosoftReader,
	markOf,
	type OpenCalendar,
} from "./read.js";
import { Refusal } from "./refusal.js";
import {
	dateOfSeries,
	type EventValues,
	fromICalendar,
	readInvitation,
	toICalendar,
} from "./translate.js";

/** https://learn.microsoft.com/en-us/graph/api/event-accept, and its two sisters */
const ANSWERS: Record<string, { action: string; response: string }> = {
	ACCEPTED: { action: "accept", response: "accepted" },
	TENTATIVE: { action: "tentativelyAccept", response: "tentativelyAccepted" },
	DECLINED: { action: "decline", response: "declined" },
};

const NO_ANSWER = "NEEDS-ACTION";

const changed = () => new Refusal("This event also changed at Microsoft.");

/** What a refusal of Microsoft's says to a person. */
const reasonOf = ({ status, code }: MicrosoftError): string => {
	if (status === 429) {
		return "Microsoft gets too many requests for this account. Try it again later.";
	}
	if (code === "ErrorAccessDenied") {
		return "Microsoft doesn't let you change this calendar.";
	}
	if (code === "ErrorOccurrenceCrossingBoundary") {
		return "Microsoft doesn't let a date of a series move past the one before or after it.";
	}
	if (status === 404) return "This event isn't at Microsoft.";
	return `Microsoft didn't take this change (${code || status}).`;
};

const addressOf = ({ emailAddress }: MicrosoftGuest): string =>
	calendarAddressOf(emailAddress?.address);

/**
 * What a person can change of an event, to compare. The times count as one, and
 * so does the repeat. Each guest counts alone, and of the other guests it only
 * says that they are there, because their answers are theirs.
 */
const valuesOf = (event: EventValues, own: string): Map<string, string> =>
	new Map([
		["subject", event.subject],
		["description", event.description],
		["location", event.location],
		["showAs", event.showAs],
		["status", event.isCancelled ? "cancelled" : ""],
		["when", JSON.stringify([event.isAllDay, event.start, event.end])],
		["recurrence", JSON.stringify(event.recurrence)],
		...answersOf(event.guests, own),
	]);

const guestKey = (address: string): string => `guest ${address}`;

const answersOf = (guests: MicrosoftGuest[], own: string): [string, string][] =>
	guests.map((guest) => {
		const address = addressOf(guest);
		const says = address === own ? guest.status?.response : "";
		return [guestKey(address), says ?? ""];
	});

/** Microsoft's own list with only these guests changed. Everybody else stays. */
const guestsWith = (
	names: string[],
	wanted: MicrosoftGuest[],
	current: MicrosoftGuest[],
): MicrosoftGuest[] => {
	const isChanged = (guest: MicrosoftGuest) =>
		names.includes(guestKey(addressOf(guest)));
	return [
		...current.filter((guest) => !isChanged(guest)),
		...wanted.filter(isChanged).map(({ emailAddress, type }) => ({
			emailAddress,
			type,
		})),
	];
};

/** A request for these fields of the person's version, over what Microsoft has. */
const fieldsOf = (
	names: string[],
	mine: EventValues,
	current: Pick<MicrosoftEvent, "attendees">,
): EventFields => {
	const has = (name: string) => names.includes(name);
	const { subject, description, location, showAs, recurrence } = mine;
	const { isAllDay, start, end } = mine;
	return {
		...(has("subject") && { subject }),
		...(has("description") && {
			body: { contentType: "text", content: description },
		}),
		...(has("location") && { location: { displayName: location } }),
		...(has("showAs") && { showAs }),
		...(has("when") && { isAllDay, start, end }),
		...(has("recurrence") && { recurrence }),
		...(names.some((name) => name.startsWith("guest ")) && {
			attendees: guestsWith(names, mine.guests, current.attendees),
		}),
	};
};

/**
 * The writing half of Microsoft's calendar part. It reads the event, sends what
 * the person changed, and reads what Microsoft made of it. Microsoft mails the
 * guests.
 */
export const microsoftCalendarWriter = (
	{ open, readPart, findInvitation }: MicrosoftReader,
	{ call } = microsoftCaller(),
): Pick<NonNullable<AccountProvider["calendar"]>, "save"> => {
	const send = async <T>(
		token: string,
		request: MicrosoftRequest,
	): Promise<T> => {
		try {
			return await call<T>(token, request);
		} catch (error) {
			const isAnswer =
				error instanceof AccessTokenRefusedError ||
				// Without a code it can come from a server on the way.
				(error instanceof MicrosoftError &&
					error.code !== "" &&
					error.status < 500);
			throw isAnswer ? error : new AnswerLostError(error);
		}
	};

	/** What Microsoft has after a change that it took. */
	const lookAgain = async (
		token: string,
		calendar: OpenCalendar,
		at: PartAddress,
		id: string,
	): Promise<RemotePart | null> => {
		try {
			const found = await readPart(token, calendar, at, id);
			if (found?.part.state === "Unreadable") {
				throw new Error(found.part.reason);
			}
			return found?.part ?? null;
		} catch (error) {
			throw new AnswerLostError(error);
		}
	};

	const create = async (
		token: string,
		calendar: OpenCalendar,
		at: PartAddress,
		mine: EventValues,
	): Promise<RemotePart | null> => {
		if (mine.leavesOutDates) {
			throw new Refusal(
				"Microsoft can't leave dates out of a new series. Delete them after you save it.",
			);
		}
		const { id } = await send<MicrosoftEvent>(token, {
			method: "POST",
			path: [...calendar.path, "events"],
			body: {
				...fieldsOf(
					["subject", "description", "location", "showAs", "when"],
					mine,
					{ attendees: [] },
				),
				...(mine.recurrence && { recurrence: mine.recurrence }),
				attendees: guestsWith(
					mine.guests.map((guest) => guestKey(addressOf(guest))),
					mine.guests,
					[],
				),
				...markOf(at.eventId),
			},
		});
		return lookAgain(token, calendar, at, id);
	};

	const settle = async (
		token: string,
		{ at, was, icalData, sentBefore }: RemoteSave,
		onRead: (part: RemotePart | null) => void,
	): Promise<RemotePart | null> => {
		const calendar = await open(token, at.calendarId).catch((error) => {
			if (!(error instanceof MicrosoftError) || error.status !== 404) {
				throw error;
			}
			throw new Refusal("You can't open this calendar at Microsoft any more.");
		});
		const own = calendarAddressOf(calendar.address);
		const isInvitation = at.eventId === "";
		const isNew = was === "" && !isInvitation;
		const notThere = () =>
			new Refusal(
				"Microsoft didn't answer. Your change can still arrive, so look before you do it again.",
			);

		if (isNew && !sentBefore) {
			return create(token, calendar, at, fromICalendar(icalData));
		}

		const invitation = isInvitation ? readInvitation(icalData) : null;
		const mine = invitation || icalData === "" ? null : fromICalendar(icalData);
		const isDelete = icalData === "";
		const guests = invitation?.guests ?? mine?.guests ?? [];
		const ownKey = guestKey(own);
		const answer = new Map(answersOf(guests, own)).get(ownKey) ?? "";

		const found: FoundPart | null = invitation
			? await findInvitation(token, calendar, invitation.uid)
			: await readPart(token, calendar, at);
		const theirs = found?.part ?? null;
		if (theirs?.state === "Unreadable") {
			throw new Refusal("Remit can't read this event at Microsoft.");
		}
		onRead(theirs?.state === "Present" ? theirs : null);
		if (!found || theirs?.state !== "Present") {
			if (isDelete) return at.recurrenceId === "" ? null : theirs;
			if (sentBefore && isNew) throw notThere();
			// Outlook can take an event away after a "no".
			if (sentBefore && answer === "DECLINED") return theirs;
			throw new Refusal(
				invitation
					? "Microsoft doesn't have this invitation, so it can't pass your answer on."
					: "This event isn't at Microsoft.",
			);
		}
		if (isNew) return theirs;

		const current = theirs.original as MicrosoftEvent;
		const path = [...calendar.path, "events", current.id];
		const whole = found.series ?? current;
		const has = valuesOf(fromICalendar(theirs.icalData), own);
		// The first answer to an invitation starts from the open question.
		const before = invitation
			? new Map(has).set(ownKey, NO_ANSWER)
			: valuesOf(fromICalendar(was), own);
		if (isDelete) {
			if (differing(before, has).length > 0) throw changed();
			if (sentBefore) throw notThere();
			await send(token, { method: "DELETE", path });
			const { series } = found;
			return series
				? cancelledPart(
						at,
						series,
						dateOfSeries(series, current.originalStart ?? ""),
					)
				: null;
		}

		const wants = mine
			? valuesOf(mine, own)
			: new Map(before).set(ownKey, answer);
		const left = differing(before, wants).filter(
			(name) => has.get(name) !== wants.get(name),
		);
		if (left.length === 0) return theirs;
		if (left.some((name) => has.get(name) !== before.get(name))) {
			throw changed();
		}
		if (sentBefore) throw notThere();

		if (left.includes(ownKey) && !current.isOrganizer) {
			const given = ANSWERS[answer];
			if (!given) {
				throw new Refusal("Microsoft can't take an answer back.");
			}
			if (left.length > 1) {
				throw new Refusal("Change the event and your answer one by one.");
			}
			await send(token, {
				method: "POST",
				path: [...path, given.action],
				body: { sendResponse: current.responseRequested !== false },
			});
			const now = await lookAgain(token, calendar, theirs.at, whole.id);
			if (now?.state !== "Present") return now;
			// Microsoft only says that it took the answer, so it can show it later.
			const answered = {
				...(now.original as MicrosoftEvent),
				responseStatus: { response: given.response },
			};
			const context = { address: calendar.address, series: found.series };
			return { ...now, icalData: toICalendar(answered, context) };
		}
		if (!mine) throw changed();
		if (mine.isCancelled) {
			throw new Refusal(
				"Microsoft calls an event off when you delete it. Delete it instead.",
			);
		}
		if (current.isOnlineMeeting && left.includes("description")) {
			throw new Refusal(
				"A new description can break the link of this online meeting. Change it in Outlook.",
			);
		}
		const movesSeries = left.includes("when") || left.includes("recurrence");
		const ownDates = [
			...(current.cancelledOccurrences ?? []),
			...(current.exceptionOccurrences ?? []),
		];
		// Nothing says that Microsoft keeps them.
		if (movesSeries && ownDates.length > 0) {
			throw new Refusal(
				"Outlook would undo the dates of this series that were changed or deleted. Change it in Outlook.",
			);
		}
		await send(token, {
			method: "PATCH",
			path,
			body: fieldsOf(left, mine, current),
		});
		return lookAgain(token, calendar, theirs.at, whole.id);
	};

	return {
		save: async (token, change) => {
			const seen: { part?: RemotePart | null } = {};
			const refused = (reason: string): RemoteSaveResult => ({
				kind: "Refused",
				reason,
				...seen,
			});
			try {
				const part = await settle(token, change, (read) => {
					seen.part = read;
				});
				return { kind: "Saved", part };
			} catch (error) {
				if (error instanceof Refusal) return refused(error.message);
				// A refused look says nothing about the change that was sent before.
				const isAboutTheChange =
					error instanceof MicrosoftError &&
					error.status < 500 &&
					!change.sentBefore;
				if (!isAboutTheChange) throw error;
				return refused(reasonOf(error));
			}
		},
	};
};
