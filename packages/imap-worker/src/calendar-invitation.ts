import {
	applyAnswer,
	calendarAddressOf,
	parseCalendar,
	participationOf,
	SUGGESTION_STATE_OF_ANSWER,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
	ICalendarStore,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	CalendarChangeState,
	CalendarInviteAnswer,
	CalendarSuggestionState,
} from "@remit/domain-enums";
import type { RemotePart, UnreadablePart } from "@remit/mail-oauth-service";

const ANSWERS = Object.values(CalendarInviteAnswer);
type Answer = (typeof ANSWERS)[number];

/** The event at the provider that an answer was waiting for, as remit has it. */
interface FoundEvent {
	object: CalendarObjectItem | null;
	/** Its own pending change, made after the answer: remit didn't have the event then. */
	open: CalendarChangeItem | null;
	calendarObjectId: string;
	/** The answer as a change of this event. */
	change: CalendarChangeItem;
	/** The answer that goes out, or null when that isn't one on the event. */
	answer: Answer | null;
}

/**
 * What becomes of an answer whose event was looked up. `Move` puts it on the
 * event. `Overtaken` drops it, because the person changed the whole event since.
 */
export type SoughtInvitation =
	| { kind: "Move" | "Overtaken"; event: FoundEvent; part: RemotePart }
	| { kind: "PutBack"; state: CalendarChangeItem["state"]; reason: string };

export const invitationUidOf = async ({
	icalData,
}: CalendarChangeItem): Promise<string> => {
	const parsed = await parseCalendar(icalData);
	if (parsed.ok) return parsed.value.uid;
	throw new Error(`a stored answer can't be read: ${parsed.error.code}`);
};

/** The person's answer on an event of their calendar. */
const answerOn = async (
	icalData: string,
	address: string,
): Promise<Answer | null> => {
	const parsed = await parseCalendar(icalData);
	if (!parsed.ok) return null;
	const stands = participationOf(parsed.value.master, new Set([address]));
	return ANSWERS.find((one) => one === stands) ?? null;
};

/**
 * Takes the answer over onto the event as the provider has it. The change starts
 * from that event without an answer, so another answer that the person gave there
 * is a conflict, and nothing but their own line goes out.
 */
export const seekInvitation = async (
	{ repos }: Pick<ICalendarStore, "repos">,
	calendar: CalendarCollectionItem,
	change: CalendarChangeItem,
	part: RemotePart | UnreadablePart | null,
	provider: string,
): Promise<SoughtInvitation> => {
	const refuse = (reason: string): SoughtInvitation => ({
		kind: "PutBack",
		state: CalendarChangeState.Refused,
		reason,
	});
	if (part?.state === "Unreadable") {
		return refuse(
			`Remit can't read this event at ${provider}, so it can't pass your answer on.`,
		);
	}
	if (part?.state !== "Present") {
		return refuse(
			`${provider} doesn't have this invitation, so it can't pass your answer on.`,
		);
	}
	const { calendarId, remoteCalendarId, timezone, accountConfigId } = calendar;
	if (part.at.calendarId !== remoteCalendarId) {
		throw new Error("The provider found the invitation in another calendar");
	}
	const address = calendarAddressOf(remoteCalendarId);
	const answer = await answerOn(change.icalData, address);
	const [base, mine] = await Promise.all(
		[null, answer].map((one) =>
			applyAnswer(part.icalData, timezone, address, one, ""),
		),
	);
	if (!base?.ok || !mine?.ok) {
		return refuse(
			`You aren't on the guest list of this event at ${provider}, so Remit can't pass your answer on.`,
		);
	}

	const resourceName = part.at.eventId;
	const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
	const other = await repos.calendarChange.find(
		accountConfigId,
		calendarObjectId,
	);
	const open = other?.state === CalendarChangeState.Pending ? other : null;
	if (open && open.recurrenceId !== "") {
		return {
			kind: "PutBack",
			state: CalendarChangeState.Unconfirmed,
			reason: "Another change of this event comes first.",
		};
	}
	const event = {
		calendarObjectId,
		object: await repos.calendarObject.find(calendarId, calendarObjectId),
		open,
		answer: open ? await answerOn(open.icalData, address) : answer,
		change: {
			...change,
			calendarObjectId,
			resourceName,
			baseIcalData: base.value,
			icalData: mine.value,
		},
	};
	return { kind: open ? "Overtaken" : "Move", event, part };
};

/**
 * Lets the cards of an event show the answer that is on it, or ask again. One
 * date of a series says nothing about the answer to all of it.
 */
export const cardsAsIn = async (
	{ repos }: Pick<ICalendarStore, "repos">,
	{ accountConfigId, calendarObjectId, recurrenceId }: CalendarChangeItem,
	{ remoteCalendarId }: CalendarCollectionItem,
	icalData: string,
): Promise<CalendarWrite[]> => {
	if (recurrenceId !== "") return [];
	const cards = await repos.calendarSuggestion.listByAcceptedCalendarObjects(
		accountConfigId,
		[calendarObjectId],
	);
	const address = calendarAddressOf(remoteCalendarId);
	const answer = icalData && (await answerOn(icalData, address));
	return cards.map(({ suggestionId }) => ({
		kind: "SettleSuggestion",
		accountConfigId,
		suggestionId,
		settle: answer
			? {
					state: SUGGESTION_STATE_OF_ANSWER[answer],
					acceptedCalendarObjectId: calendarObjectId,
				}
			: {
					state: CalendarSuggestionState.Pending,
					acceptedCalendarObjectId: "",
				},
	}));
};

/** Lets the cards that point to one event point to another, with its answer. */
export const movedCards = async (
	{ repos }: Pick<ICalendarStore, "repos">,
	accountConfigId: string,
	from: string,
	to: string,
	answer: Answer | null = null,
): Promise<CalendarWrite[]> =>
	(
		await repos.calendarSuggestion.listByAcceptedCalendarObjects(
			accountConfigId,
			[from],
		)
	).map(({ suggestionId, state }) => ({
		kind: "SettleSuggestion",
		accountConfigId,
		suggestionId,
		settle: {
			state: answer ? SUGGESTION_STATE_OF_ANSWER[answer] : state,
			acceptedCalendarObjectId: to,
		},
	}));
