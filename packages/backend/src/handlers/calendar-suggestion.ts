import type {
	AcceptCalendarSuggestionInput,
	CalendarInviteAnswer as CalendarInviteAnswerValue,
	CalendarSuggestionResponse,
} from "@remit/api-openapi-types";
import {
	acceptCalendarSuggestion,
	answersOvertakenBy,
	correctCalendarSuggestion,
	isConnected,
	planReopen,
	SUGGESTION_STATE_OF_ANSWER,
} from "@remit/calendar-service";
import {
	type CalendarSuggestionItem,
	filterRuleFromClauses,
	type ICalendarSuggestionRepository,
	type IEnvelopeRepository,
	type IFilterRepository,
	type IThreadMessageRepository,
	isSenderMuted,
} from "@remit/data-ports";
import { BadRequestError } from "@remit/data-ports/errors";
import { base36uuid } from "@remit/data-ports/id";
import {
	CalendarInviteAnswer,
	CalendarInviteMethod,
	CalendarSource,
	CalendarSuggestionState,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	FilterState,
} from "@remit/domain-enums";
import { listedFolderOf } from "@remit/mailbox-service";
import { pushCalendarChange } from "../service/calendar-change-push.js";
import type { RemitClient } from "../service/data-client.js";
import {
	answerConnected,
	answerPlaces,
	type ConnectedEvent,
	removeWaiting,
} from "../service/invitation-answer.js";
import type {
	CalendarSuggestionActionOperationIds,
	CalendarSuggestionOperationIds,
	HandlerContext,
	MessageCalendarSuggestionOperationIds,
	OperationHandler,
} from "../types.js";
import { type CalendarOutcome, refuseCalendar } from "./calendar.js";
import {
	answerRefusal,
	decidingAgain,
	pickEventUpdate,
	toChangeResponse,
} from "./calendar-event.js";

/**
 * The raw invitation bytes stay on the server. A client renders the projected
 * fields; the bytes exist so accepting can write them into a calendar
 * unchanged, and shipping them would invite a second, divergent renderer.
 */
export const toCalendarSuggestionResponse = (
	item: CalendarSuggestionItem,
	answerOvertakenBy: CalendarSuggestionResponse["answerOvertakenBy"],
): CalendarSuggestionResponse => {
	const { icalData: _icalData, ...response } = item;
	return { ...response, supersededByThreadId: "", answerOvertakenBy };
};

export const toCalendarSuggestionResponses = async (
	deps: {
		threadMessage: Pick<IThreadMessageRepository, "findByMessageId">;
		calendarSuggestion: Pick<
			ICalendarSuggestionRepository,
			"listByAcceptedCalendarObjects"
		>;
	},
	accountConfigId: string,
	items: CalendarSuggestionItem[],
): Promise<CalendarSuggestionResponse[]> =>
	Promise.all(
		(
			await answersOvertakenBy(deps.calendarSuggestion, accountConfigId, items)
		).map(async ({ suggestion, answerOvertakenBy }) => {
			const response = toCalendarSuggestionResponse(
				suggestion,
				answerOvertakenBy,
			);
			if (suggestion.supersededByMessageId === "") return response;
			const newer = await deps.threadMessage.findByMessageId(
				accountConfigId,
				suggestion.supersededByMessageId,
			);
			return { ...response, supersededByThreadId: newer?.threadId ?? "" };
		}),
	);

/** The cards with where their answer goes, and what the provider still has to get. */
const respond = async (
	client: RemitClient<never>,
	accountConfigId: string,
	items: CalendarSuggestionItem[],
): Promise<CalendarSuggestionResponse[]> => {
	const responses = await toCalendarSuggestionResponses(
		client,
		accountConfigId,
		items,
	);
	const places = await decidingAgain(async () =>
		Promise.all(items.map(await answerPlaces(client, accountConfigId, items))),
	);
	return responses.map((response, index) => {
		const { connected, change } = places[index];
		return {
			...response,
			...(connected && { answersIn: connected.collection.calendarId }),
			...(change && { change: toChangeResponse(change) }),
		};
	});
};

const respondOne = async (
	client: RemitClient<never>,
	accountConfigId: string,
	item: CalendarSuggestionItem,
): Promise<CalendarSuggestionResponse> => {
	const [response] = await respond(client, accountConfigId, [item]);
	if (!response) throw new Error("unreachable: one item in, one response out");
	return response;
};

/**
 * The states a person can move a pending card into. `Superseded` is the
 * producer's alone — a revision retires a card, a person never does — and the
 * rest are terminal.
 */
export const assertSettleable = (
	suggestion: CalendarSuggestionItem,
	target: CalendarSuggestionItem["state"],
): void => {
	if (suggestion.state === CalendarSuggestionState.Pending) return;
	if (suggestion.state === target) return;
	throw new BadRequestError(
		`This suggestion was already ${suggestion.state.toLowerCase()}, so it can't be ${target.toLowerCase()}.`,
	);
};

/**
 * The mail address the card's event should name as the accepting attendee: the
 * account the invitation arrived on. Resolved from the message rather than
 * asked of the client, so an ATTENDEE line can never name an address the user
 * does not own.
 */
const accountEmailForMessage = async (
	client: RemitClient<never>,
	messageId: string,
): Promise<string> => {
	const accountId = await client.mailbox.resolveAccountId(
		await listedFolderOf(client.message, messageId),
	);
	if (!accountId) {
		throw new BadRequestError(
			"The folder this invitation arrived in is gone, so there is no address to accept as.",
		);
	}
	const account = await client.account.get(accountId);
	return account.email;
};

/** What muting a sender needs, so it can be driven without a live table. */
export interface MuteSenderDeps {
	envelope: Pick<IEnvelopeRepository, "getMessageData">;
	filter: Pick<IFilterRepository, "create" | "listByAccountAndState">;
}

/**
 * The standing rule `dismiss{muteSender:true}` writes: the user saying they do
 * not want this sender's invitations offered. It goes through the existing
 * `Filter` entity rather than a second rules table, so it is visible and
 * editable beside every other rule the user has, and matches on the message's
 * From address rather than on the invitation's ORGANIZER — a `PUBLISH` names
 * no organizer at all, and the sender is who the user is refusing.
 *
 * At most one rule per sender. Dismissing the same card twice, or muting a
 * sender already muted from another card, is the same instruction repeated —
 * a second identical rule would only be a second row for the settings page to
 * show and the user to delete twice.
 */
export const muteSender = async (
	deps: MuteSenderDeps,
	accountConfigId: string,
	messageId: string,
): Promise<void> => {
	const data = await deps.envelope.getMessageData(messageId);
	const from = data.envelopeAddress.find(
		(address) => address.addressRole === "from",
	);
	if (!from) {
		throw new BadRequestError(
			"This message names no sender, so there is nobody to mute.",
		);
	}
	const active = await deps.filter.listByAccountAndState(
		accountConfigId,
		FilterState.Active,
	);
	if (isSenderMuted(active, from.normalizedEmail)) return;
	await deps.filter.create({
		accountConfigId,
		name: `Muted invitations from ${from.normalizedEmail}`,
		scope: FilterScope.Standing,
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: [
				{ field: FilterClauseField.From, value: from.normalizedEmail },
			],
		}),
	});
};

/**
 * Moves a card to a decision. Idempotent by design: a client that retries a
 * decline gets the same answer rather than a 400, and only a card in a
 * different terminal state is refused.
 */
export const settleSuggestion = async (
	repo: ICalendarSuggestionRepository,
	accountConfigId: string,
	suggestionId: string,
	state: CalendarSuggestionItem["state"],
): Promise<CalendarSuggestionItem> => {
	const suggestion = await repo.get(accountConfigId, suggestionId);
	assertSettleable(suggestion, state);
	if (suggestion.state === state) return suggestion;
	return repo.settle(accountConfigId, suggestionId, {
		state,
		acceptedCalendarObjectId: "",
	});
};

export const CalendarSuggestionOperations: Record<
	CalendarSuggestionOperationIds,
	OperationHandler<CalendarSuggestionOperationIds>
> = {
	CalendarSuggestionOperations_listCalendarSuggestions: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { state, continuationToken } = context.request.query as {
			state: CalendarSuggestionItem["state"];
			continuationToken?: string;
		};

		const client = ctx.client;
		const page = await client.calendarSuggestion.listByState(
			accountConfigId,
			state,
			{
				continuationToken,
				endsAfter:
					state === CalendarSuggestionState.Pending
						? new Date().toISOString()
						: new Date(0).toISOString(),
			},
		);

		return {
			items: await respond(client, accountConfigId, page.items),
			continuationToken: page.continuationToken,
		};
	},
};

export const MessageCalendarSuggestionOperations: Record<
	MessageCalendarSuggestionOperationIds,
	OperationHandler<MessageCalendarSuggestionOperationIds>
> = {
	MessageCalendarSuggestionOperations_listMessageCalendarSuggestions: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageId } = context.request.params as { messageId: string };

		const client = ctx.client;
		const items = await client.calendarSuggestion.listByMessage(
			accountConfigId,
			messageId,
		);

		return {
			items: await respond(client, accountConfigId, items),
			continuationToken: undefined,
		};
	},
};

type AnswerCaller = HandlerContext<"calendar">;

/**
 * Answers in the connected calendar, or takes the answer back, and then settles
 * the card. When that second step fails, the same request again finishes it.
 */
const answerInConnected = async (
	{ client, identity: { accountConfigId } }: AnswerCaller,
	suggestion: CalendarSuggestionItem,
	connected: ConnectedEvent,
	replaced: ConnectedEvent | null,
	answer: CalendarInviteAnswerValue,
): Promise<CalendarOutcome<null>> => {
	const { calendarStore } = client;
	const answered = await answerConnected(
		connectedDepsOf(client),
		connected,
		suggestion,
		await accountEmailForMessage(client, suggestion.messageId),
		answer,
	);
	if (!answered.ok) return answered;
	const { value: calendarObjectId } = answered;
	// Every card about this event follows, as after an answer on the event itself.
	const others =
		await calendarStore.repos.calendarSuggestion.listByAcceptedCalendarObjects(
			accountConfigId,
			[calendarObjectId],
		);
	const cards = new Set([
		suggestion.suggestionId,
		...others.map(({ suggestionId }) => suggestionId),
	]);
	await calendarStore.commit([
		...removeWaiting(replaced),
		...[...cards].map((suggestionId) => ({
			kind: "SettleSuggestion" as const,
			accountConfigId,
			suggestionId,
			settle: {
				state: SUGGESTION_STATE_OF_ANSWER[answer],
				acceptedCalendarObjectId: calendarObjectId,
			},
		})),
	]);
	return { ok: true, value: null };
};

const connectedDepsOf = ({
	calendarStore,
	queues,
}: AnswerCaller["client"]) => ({
	calendarStore,
	newId: base36uuid,
	pushChange: pushCalendarChange(queues.calendar),
});

const acceptFor = async (
	caller: AnswerCaller,
	suggestionId: string,
	input: AcceptCalendarSuggestionInput,
): Promise<CalendarOutcome<null>> => {
	const { client } = caller;
	const { accountConfigId } = caller.identity;
	const {
		calendarId,
		answer = CalendarInviteAnswer.Accepted,
		event: corrections,
	} = input;
	const suggestion = await client.calendarSuggestion.get(
		accountConfigId,
		suggestionId,
	);
	if (answer === CalendarInviteAnswer.Declined) {
		throw new BadRequestError(
			"Accepting cannot decline an invitation. Decline it with decline instead.",
		);
	}
	if (
		answer === CalendarInviteAnswer.Tentative &&
		suggestion.method === CalendarInviteMethod.Cancel
	) {
		throw new BadRequestError(
			"This is a cancellation, so there is nothing to answer maybe to.",
		);
	}
	assertSettleable(suggestion, SUGGESTION_STATE_OF_ANSWER[answer]);

	// Reads the collection through the caller's own account config, so a
	// calendarId naming somebody else's collection is a 404 before anything
	// is written into it.
	const collection = await client.calendarCollection.get(
		accountConfigId,
		calendarId,
	);
	const { connected, replaced } = await (
		await answerPlaces(client, accountConfigId, [suggestion])
	)(suggestion);
	if (connected) {
		const { collection: answering } = connected;
		if (answering.calendarId !== calendarId) {
			return refuseCalendar(
				"AnswerInConnectedCalendar",
				`The answer to this invitation goes to the calendar "${answering.displayName}" (${answering.calendarId}), so accept it there.`,
			);
		}
		if (corrections && Object.keys(corrections).length > 0) {
			return refuseCalendar(
				"NotOrganizer",
				"somebody else organizes this event, so you can only answer it",
			);
		}
		return answerInConnected(caller, suggestion, connected, replaced, answer);
	}
	if (collection.source === CalendarSource.Subscribed) {
		throw new BadRequestError(
			`"${collection.displayName}" is subscribed to a feed and is read-only — accept the invitation into another calendar`,
		);
	}
	if (
		isConnected(collection) &&
		suggestion.method !== CalendarInviteMethod.Cancel
	) {
		return refuseCalendar(
			"ConnectedCalendar",
			`This event can't be added to "${collection.displayName}" from a mail. Add it to one of Remit's own calendars.`,
		);
	}

	const corrected =
		corrections === undefined
			? { ok: true as const, value: suggestion }
			: await correctCalendarSuggestion(
					suggestion,
					pickEventUpdate(corrections),
					collection.timezone,
				);
	if (!corrected.ok) throw new BadRequestError(corrected.error.message);
	const accepted = await acceptCalendarSuggestion(client.calendarStore, {
		accountConfigId,
		calendarId,
		suggestion: corrected.value,
		attendee: await accountEmailForMessage(client, suggestion.messageId),
		answer,
		before: removeWaiting(replaced),
	});
	if (!accepted.ok) throw new BadRequestError(accepted.error.message);
	return { ok: true, value: null };
};

const declineFor = async (
	caller: AnswerCaller,
	suggestionId: string,
): Promise<CalendarOutcome<null>> => {
	const { client } = caller;
	const { accountConfigId } = caller.identity;
	const suggestion = await client.calendarSuggestion.get(
		accountConfigId,
		suggestionId,
	);
	assertSettleable(suggestion, CalendarSuggestionState.Declined);
	const { connected, replaced } = await (
		await answerPlaces(client, accountConfigId, [suggestion])
	)(suggestion);
	if (connected) {
		return answerInConnected(
			caller,
			suggestion,
			connected,
			replaced,
			CalendarInviteAnswer.Declined,
		);
	}
	// Turning a cancellation down leaves the event as it is.
	if (replaced && suggestion.method !== CalendarInviteMethod.Cancel) {
		await client.calendarStore.commit(removeWaiting(replaced));
	}
	await settleSuggestion(
		client.calendarSuggestion,
		accountConfigId,
		suggestionId,
		CalendarSuggestionState.Declined,
	);
	return { ok: true, value: null };
};

const reopenFor = async (
	{ client, identity: { accountConfigId } }: AnswerCaller,
	suggestionId: string,
): Promise<CalendarOutcome<null>> => {
	const { calendarStore } = client;
	const suggestion = await client.calendarSuggestion.get(
		accountConfigId,
		suggestionId,
	);
	const planned = await planReopen(calendarStore, {
		accountConfigId,
		suggestion,
	});
	if (!planned.ok) throw new BadRequestError(planned.error.message);
	const isAnswered = suggestion.state !== CalendarSuggestionState.Dismissed;
	const place =
		planned.value.length > 0 && isAnswered
			? await (await answerPlaces(client, accountConfigId, [suggestion]))(
					suggestion,
				)
			: null;
	if (place?.connected) {
		const takenBack = await answerConnected(
			connectedDepsOf(client),
			place.connected,
			suggestion,
			"",
			null,
		);
		if (!takenBack.ok) return takenBack;
	}
	await calendarStore.commit([
		...removeWaiting(place?.replaced ?? null),
		...planned.value,
	]);
	return { ok: true, value: null };
};

/** Runs an answer, and gives the card as it is after it. */
const answering =
	(
		run: (
			caller: AnswerCaller,
			suggestionId: string,
			body: unknown,
		) => Promise<CalendarOutcome<null>>,
	): OperationHandler<CalendarSuggestionActionOperationIds, "calendar"> =>
	async (context, caller) => {
		const { suggestionId } = context.request.params as {
			suggestionId: string;
		};
		const { client } = caller;
		const { accountConfigId } = caller.identity;
		const answered = await decidingAgain(() =>
			run(caller, suggestionId, context.request.requestBody),
		);
		if (!answered.ok) return answerRefusal(answered.error);
		return respondOne(
			client,
			accountConfigId,
			await client.calendarSuggestion.get(accountConfigId, suggestionId),
		);
	};

export const CalendarSuggestionActionOperations: Record<
	CalendarSuggestionActionOperationIds,
	OperationHandler<CalendarSuggestionActionOperationIds, "calendar">
> = {
	CalendarSuggestionActionOperations_acceptCalendarSuggestion: answering(
		(caller, suggestionId, body) =>
			acceptFor(caller, suggestionId, body as AcceptCalendarSuggestionInput),
	),

	CalendarSuggestionActionOperations_declineCalendarSuggestion:
		answering(declineFor),

	CalendarSuggestionActionOperations_dismissCalendarSuggestion: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { suggestionId } = context.request.params as {
			suggestionId: string;
		};
		const body = (context.request.requestBody ?? {}) as {
			muteSender?: boolean;
		};

		const client = ctx.client;
		const dismissed = await settleSuggestion(
			client.calendarSuggestion,
			accountConfigId,
			suggestionId,
			CalendarSuggestionState.Dismissed,
		);
		if (body.muteSender) {
			await muteSender(client, accountConfigId, dismissed.messageId);
		}

		return respondOne(client, accountConfigId, dismissed);
	},

	CalendarSuggestionActionOperations_reopenCalendarSuggestion:
		answering(reopenFor),
};
