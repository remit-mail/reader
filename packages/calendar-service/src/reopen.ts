import type { CalendarAnswerOvertaken as CalendarAnswerOvertakenValue } from "@remit/api-openapi-types";
import type {
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarRepositories,
	CalendarSuggestionItem,
	CalendarWrite,
	ICalendarStore,
	ICalendarSuggestionRepository,
} from "@remit/data-ports";
import {
	CalendarAnswerOvertaken,
	CalendarInviteMethod,
	CalendarSuggestionState,
} from "@remit/domain-enums";
import { isConnected } from "./connected.js";
import { type CalendarResult, calendarFailure } from "./errors.js";
import { deleteCalendarObjectWrite } from "./put.js";
import { followingUidPrefix } from "./scope.js";

export interface ReopenCalendarSuggestionInput {
	accountConfigId: string;
	suggestion: CalendarSuggestionItem;
}

const answeredStates: ReadonlySet<CalendarSuggestionItem["state"]> = new Set([
	CalendarSuggestionState.Accepted,
	CalendarSuggestionState.Tentative,
]);

type SuggestionHolders = Pick<
	ICalendarSuggestionRepository,
	"listByAcceptedCalendarObjects"
>;

const holdersByObject = async (
	calendarSuggestion: SuggestionHolders,
	accountConfigId: string,
	suggestions: CalendarSuggestionItem[],
): Promise<Map<string, CalendarSuggestionItem[]>> => {
	const objectIds = [
		...new Set(
			suggestions
				.map((suggestion) => suggestion.acceptedCalendarObjectId)
				.filter((objectId) => objectId !== ""),
		),
	];
	const byObject = new Map<string, CalendarSuggestionItem[]>();
	for (const holder of await calendarSuggestion.listByAcceptedCalendarObjects(
		accountConfigId,
		objectIds,
	)) {
		if (!answeredStates.has(holder.state)) continue;
		const held = byObject.get(holder.acceptedCalendarObjectId) ?? [];
		held.push(holder);
		byObject.set(holder.acceptedCalendarObjectId, held);
	}
	return byObject;
};

const othersIn = (
	byObject: Map<string, CalendarSuggestionItem[]>,
	suggestion: CalendarSuggestionItem,
): CalendarSuggestionItem[] =>
	(byObject.get(suggestion.acceptedCalendarObjectId) ?? []).filter(
		(other) => other.suggestionId !== suggestion.suggestionId,
	);

const overtakenOf = (
	holders: CalendarSuggestionItem[],
): CalendarAnswerOvertakenValue =>
	holders.some((other) => other.method === CalendarInviteMethod.Cancel)
		? CalendarAnswerOvertaken.Cancellation
		: CalendarAnswerOvertaken.None;

export const answersOvertakenBy = async (
	calendarSuggestion: SuggestionHolders,
	accountConfigId: string,
	suggestions: CalendarSuggestionItem[],
): Promise<
	{
		suggestion: CalendarSuggestionItem;
		answerOvertakenBy: CalendarAnswerOvertakenValue;
	}[]
> => {
	const byObject = await holdersByObject(
		calendarSuggestion,
		accountConfigId,
		suggestions,
	);
	return suggestions.map((suggestion) => ({
		suggestion,
		answerOvertakenBy: overtakenOf(othersIn(byObject, suggestion)),
	}));
};

const locateAnswered = async (
	repos: CalendarRepositories,
	collections: CalendarCollectionItem[],
	calendarObjectId: string,
): Promise<
	{ collection: CalendarCollectionItem; object: CalendarObjectItem } | undefined
> => {
	for (const collection of collections) {
		const object = await repos.calendarObject.find(
			collection.calendarId,
			calendarObjectId,
		);
		if (object !== null) return { collection, object };
	}
	return undefined;
};

const partsOf = async (
	repos: CalendarRepositories,
	suggestion: CalendarSuggestionItem,
	collection: CalendarCollectionItem,
	answered: CalendarObjectItem,
): Promise<CalendarObjectItem[]> => [
	answered,
	...(await repos.calendarObject.listByUidPrefix(
		collection.calendarId,
		followingUidPrefix(suggestion.icalUid),
	)),
];

/**
 * The writes that take an answer back. They remove the event from remit's own
 * calendars only: in a connected one the event stays, and the answer on it is
 * taken back as a change of its own. Nothing to write for a card that asks.
 */
export const planReopen = async (
	{ repos }: Pick<ICalendarStore, "repos">,
	{ accountConfigId, suggestion }: ReopenCalendarSuggestionInput,
): Promise<CalendarResult<CalendarWrite[]>> => {
	if (suggestion.state === CalendarSuggestionState.Pending) {
		return { ok: true, value: [] };
	}
	if (suggestion.state === CalendarSuggestionState.Superseded) {
		return calendarFailure(
			"NotReopenable",
			"A later message replaced this invitation, so answer that one instead.",
		);
	}
	if (suggestion.method === CalendarInviteMethod.Cancel) {
		return calendarFailure(
			"NotReopenable",
			"This is a cancellation, so there is no answer to take back.",
		);
	}

	const holders = othersIn(
		await holdersByObject(repos.calendarSuggestion, accountConfigId, [
			suggestion,
		]),
		suggestion,
	);
	if (overtakenOf(holders) === CalendarAnswerOvertaken.Cancellation) {
		return calendarFailure(
			"AnswerOvertaken",
			"The cancellation of this event was answered into the same event, so this answer can no longer be taken back.",
		);
	}

	const located =
		suggestion.acceptedCalendarObjectId === "" || holders.length > 0
			? undefined
			: await locateAnswered(
					repos,
					(
						await repos.calendarCollection.listByAccountConfig(accountConfigId)
					).filter((collection) => !isConnected(collection)),
					suggestion.acceptedCalendarObjectId,
				);
	const removals = located
		? (
				await partsOf(repos, suggestion, located.collection, located.object)
			).map((object) =>
				deleteCalendarObjectWrite({
					accountConfigId,
					calendarId: located.collection.calendarId,
					calendarObjectId: object.calendarObjectId,
				}),
			)
		: [];

	return {
		ok: true,
		value: [
			...removals,
			{
				kind: "SettleSuggestion",
				accountConfigId,
				suggestionId: suggestion.suggestionId,
				settle: {
					state: CalendarSuggestionState.Pending,
					acceptedCalendarObjectId: "",
				},
			},
		],
	};
};

export const reopenCalendarSuggestion = async (
	store: ICalendarStore,
	input: ReopenCalendarSuggestionInput,
): Promise<CalendarResult<CalendarSuggestionItem>> => {
	const planned = await planReopen(store, input);
	if (!planned.ok) return planned;
	await store.commit(planned.value);
	return {
		ok: true,
		value: await store.repos.calendarSuggestion.get(
			input.accountConfigId,
			input.suggestion.suggestionId,
		),
	};
};
