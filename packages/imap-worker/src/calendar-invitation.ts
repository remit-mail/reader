import {
	calendarAddressOf,
	parseCalendar,
	participationOf,
	SUGGESTION_STATE_OF_ANSWER,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarWrite,
	ICalendarStore,
} from "@remit/data-ports";
import {
	CalendarInviteAnswer,
	CalendarSuggestionState,
} from "@remit/domain-enums";

const ANSWERS = Object.values(CalendarInviteAnswer);
type Answer = (typeof ANSWERS)[number];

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

/** Lets the cards that point to one event point to another. */
export const movedCards = async (
	{ repos }: Pick<ICalendarStore, "repos">,
	accountConfigId: string,
	from: string,
	to: string,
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
		settle: { state, acceptedCalendarObjectId: to },
	}));
