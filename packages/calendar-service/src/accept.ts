import type { CalendarInviteAnswer as CalendarInviteAnswerValue } from "@remit/api-openapi-types";
import type {
	CalendarObjectItem,
	CalendarSuggestionItem,
	CalendarWrite,
	ICalendarStore,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	CalendarInviteAnswer,
	CalendarInviteMethod,
	CalendarSuggestionState,
	RecurrenceScope,
} from "@remit/domain-enums";
import ICAL from "ical.js";
import { isConnected } from "./connected.js";
import type { CalendarResult } from "./errors.js";
import {
	type ParsedCalendar,
	parseCalendar,
	serializeCalendar,
} from "./parse.js";
import { attendeeLineOf, PARTSTAT_OF_ANSWER } from "./participation.js";
import { prepareCalendarObject, readWrittenObject } from "./put.js";
import { recurrenceSlotOf } from "./reply.js";
import { parsedOrThrow } from "./scheduling.js";
import { applyScopedDelete } from "./scope.js";
import { cancelledDateOf, listInState, mailAddressOf } from "./suggest.js";

const eventsOf = (component: ICAL.Component): ICAL.Component[] =>
	component.getAllSubcomponents("vevent");

/** The state a suggestion settles in for each answer. */
export const SUGGESTION_STATE_OF_ANSWER: Record<
	CalendarInviteAnswerValue,
	CalendarSuggestionItem["state"]
> = {
	[CalendarInviteAnswer.Accepted]: CalendarSuggestionState.Accepted,
	[CalendarInviteAnswer.Tentative]: CalendarSuggestionState.Tentative,
	[CalendarInviteAnswer.Declined]: CalendarSuggestionState.Declined,
};

/**
 * Marks one address with its answer, on every VEVENT of the resource — the
 * master and each override alike, since an attendee's answer is to the series.
 *
 * An ATTENDEE line already naming the user has its PARTSTAT rewritten rather
 * than a second one appended: two ATTENDEE lines for one person is a resource
 * every other client reads as two people.
 */
const markAnswered = (
	component: ICAL.Component,
	attendee: string,
	answer: CalendarInviteAnswerValue,
): void => {
	const wanted = attendee.toLowerCase();
	for (const event of eventsOf(component)) {
		const existing = event
			.getAllProperties("attendee")
			.find(
				(property) =>
					mailAddressOf(String(property.getFirstValue())).toLowerCase() ===
					wanted,
			);
		const property =
			existing ?? new ICAL.Property("attendee", event as ICAL.Component);
		property.setParameter("partstat", PARTSTAT_OF_ANSWER[answer]);
		if (!existing) {
			property.setValue(`mailto:${attendee}`);
			event.addProperty(property);
		}
	}
};

const markCancelled = (component: ICAL.Component): void => {
	for (const event of eventsOf(component)) {
		event.removeAllProperties("status");
		event.addPropertyWithValue("status", "CANCELLED");
	}
};

/**
 * The VCALENDAR a stored resource is made of, built from the invitation's own
 * bytes.
 *
 * Built by editing what arrived rather than by composing a fresh event: the
 * UID, the SEQUENCE, the recurrence rule, the overrides and every X- property
 * the organizer's client wrote survive into the calendar, which is what makes
 * the stored resource answer to the same event a later revision or a
 * cancellation names.
 *
 * The METHOD goes. A scheduling message carries one (RFC 5546); a stored
 * calendar object resource must not (RFC 4791 4.1), and leaving it in makes
 * every CalDAV client treat the user's own calendar entry as an unanswered
 * invitation.
 */
export const buildAcceptedCalendar = async (
	suggestion: Pick<CalendarSuggestionItem, "icalData" | "method">,
	attendee: string,
	answer: CalendarInviteAnswerValue,
): Promise<CalendarResult<string>> => {
	const parsed = await parseCalendar(suggestion.icalData);
	if (!parsed.ok) return parsed;

	const { component } = parsed.value;
	component.removeAllProperties("method");
	markAnswered(component, attendee, answer);
	if (suggestion.method === CalendarInviteMethod.Cancel) {
		markCancelled(component);
	}

	return { ok: true, value: serializeCalendar(component) };
};

/** The event without this one date of it, or as it was when it doesn't have that date. */
const withoutDate = async (
	icalData: string,
	date: ParsedCalendar,
	timezone: string,
): Promise<string> => {
	const event = await parsedOrThrow(icalData);
	const taken = await applyScopedDelete(event, timezone, {
		scope: RecurrenceScope.This,
		recurrenceId: recurrenceSlotOf(date.master, timezone),
		followingUid: "",
	});
	return taken.ok && taken.value.kind === "Replace"
		? taken.value.icalData
		: icalData;
};

/**
 * An invitation with the person's answer, as an event of the calendar with this
 * address. A provider knows the person by that address, whatever other address
 * of theirs the invitation went to.
 */
export const answeredInvitation = async (
	suggestion: Pick<CalendarSuggestionItem, "icalData" | "method">,
	invited: string,
	calendarAddress: string,
	answer: CalendarInviteAnswerValue,
): Promise<CalendarResult<string>> => {
	const parsed = await parseCalendar(suggestion.icalData);
	if (!parsed.ok) return parsed;
	const { component, master, overrides } = parsed.value;
	for (const event of [master, ...overrides]) {
		if (attendeeLineOf(event, calendarAddress)) continue;
		attendeeLineOf(event, invited.toLowerCase())?.setValue(
			`mailto:${calendarAddress}`,
		);
	}
	return buildAcceptedCalendar(
		{ ...suggestion, icalData: serializeCalendar(component) },
		calendarAddress,
		answer,
	);
};

export interface AcceptCalendarSuggestionInput {
	accountConfigId: string;
	calendarId: string;
	suggestion: CalendarSuggestionItem;
	/** Mail address of the person accepting — the account the message arrived on. */
	attendee: string;
	answer: CalendarInviteAnswerValue;
	/** What goes in the same commit, before the event. */
	before?: readonly CalendarWrite[];
}

/**
 * What accepting did.
 *
 * `Written` is the ordinary case: a resource is in the calendar and `object`
 * names it. `NothingToCancel` is a cancellation for a meeting this calendar
 * never held — the user never accepted the invitation, or accepted it
 * somewhere else — where the only honest act is to clear the card. Writing a
 * resource there would put an event in the calendar that exists solely to say
 * it was cancelled, which is worse than the meeting the user never had.
 */
export type AcceptOutcome = "Written" | "NothingToCancel";

export interface AcceptedCalendarSuggestion {
	suggestion: CalendarSuggestionItem;
	outcome: AcceptOutcome;
	/** The resource that was written, `null` for `NothingToCancel`. */
	object: CalendarObjectItem | null;
}

/**
 * The dates of this event that the person took out since it was sent. They can do
 * that before the event is in the calendar, and it would bring the dates back.
 */
const datesTakenOut = async (
	store: ICalendarStore,
	{ accountConfigId, suggestion }: AcceptCalendarSuggestionInput,
): Promise<ParsedCalendar[]> => {
	const cancellations = await listInState(
		store.repos.calendarSuggestion,
		accountConfigId,
		CalendarSuggestionState.Accepted,
		({ icalUid, method, sequence }) =>
			icalUid === suggestion.icalUid &&
			method === CalendarInviteMethod.Cancel &&
			sequence > suggestion.sequence,
	);
	const dates = await Promise.all(
		cancellations.map(({ icalData }) => cancelledDateOf(icalData)),
	);
	return dates.filter((date) => date !== null);
};

/**
 * Adds a suggested event to a calendar, then settles the suggestion.
 *
 * The resource is prepared by `prepareCalendarObject`, the same function every
 * other calendar write goes through, so an event added from a mail and one
 * added from the week grid are the same kind of row — and a native client
 * editing it afterwards edits the same bytes. The event and the suggestion
 * live in different databases, so the commit writes the event first and
 * settles the card second. A failure between the two leaves the card still
 * asking with the event in the calendar, and accepting again repairs it: the
 * event write lands on the same resource and the settle follows.
 *
 * Accepting a `Cancel` suggestion writes `STATUS:CANCELLED` through that same
 * path, but only onto a resource that is already there. Nothing withdraws an
 * event on its own — a cancellation reaches the calendar only because a person
 * pressed the button, and only when the calendar holds the meeting being
 * withdrawn. In a connected calendar the provider does that itself, so there a
 * cancellation only clears the card. The cancellation of one date takes that date
 * out of the event and leaves the rest of the series, with its answer, as it is.
 *
 * No mail is sent. There is no iMIP reply here and none anywhere on this path;
 * the organizer learns nothing from the user accepting.
 *
 * Idempotent. The resource is addressed by the event's UID within the
 * collection, so accepting the same suggestion twice — or accepting a later
 * revision of an event already added — rewrites the one resource rather than
 * leaving the calendar showing the meeting twice.
 */
export const acceptCalendarSuggestion = async (
	store: ICalendarStore,
	input: AcceptCalendarSuggestionInput,
): Promise<CalendarResult<AcceptedCalendarSuggestion>> => {
	const collection = await store.repos.calendarCollection.get(
		input.accountConfigId,
		input.calendarId,
	);
	const existing = isConnected(collection)
		? null
		: await store.repos.calendarObject.findByUid(
				input.calendarId,
				input.suggestion.icalUid,
			);

	const cancelledDate = await cancelledDateOf(input.suggestion.icalData);

	// A cancellation cancels something. With no resource carrying this UID
	// there is nothing in the calendar to withdraw, and writing one would
	// invent a meeting the user never had purely to mark it cancelled. Clear
	// the card and leave the calendar untouched.
	if (
		input.suggestion.method === CalendarInviteMethod.Cancel &&
		existing === null
	) {
		await store.commit([
			...(input.before ?? []),
			{
				kind: "SettleSuggestion",
				accountConfigId: input.accountConfigId,
				suggestionId: input.suggestion.suggestionId,
				settle: {
					state: cancelledDate
						? CalendarSuggestionState.Accepted
						: CalendarSuggestionState.Dismissed,
					acceptedCalendarObjectId: "",
				},
			},
		]);
		return {
			ok: true,
			value: {
				suggestion: await store.repos.calendarSuggestion.get(
					input.accountConfigId,
					input.suggestion.suggestionId,
				),
				outcome: "NothingToCancel",
				object: null,
			},
		};
	}

	const event =
		cancelledDate && existing
			? { ok: true as const, value: existing.icalData }
			: await buildAcceptedCalendar(
					input.suggestion,
					input.attendee,
					input.answer,
				);
	if (!event.ok) return event;
	let icalData = event.value;
	for (const date of cancelledDate
		? [cancelledDate]
		: await datesTakenOut(store, input)) {
		icalData = await withoutDate(icalData, date, collection.timezone);
	}

	const write = await prepareCalendarObject(collection, {
		accountConfigId: input.accountConfigId,
		calendarId: input.calendarId,
		resourceName:
			existing?.resourceName ?? `${input.suggestion.suggestionId}.ics`,
		icalData,
	});
	if (!write.ok) return write;

	const calendarObjectId = deriveCalendarObjectId(
		write.value.object.calendarId,
		write.value.object.resourceName,
	);
	await store.commit([
		...(input.before ?? []),
		write.value,
		{
			kind: "SettleSuggestion",
			accountConfigId: input.accountConfigId,
			suggestionId: input.suggestion.suggestionId,
			settle: {
				state: SUGGESTION_STATE_OF_ANSWER[input.answer],
				// The answer to the series holds the event, not the date that went.
				acceptedCalendarObjectId: cancelledDate ? "" : calendarObjectId,
			},
		},
	]);

	return {
		ok: true,
		value: {
			suggestion: await store.repos.calendarSuggestion.get(
				input.accountConfigId,
				input.suggestion.suggestionId,
			),
			outcome: "Written",
			object: await readWrittenObject(store, write.value),
		},
	};
};
