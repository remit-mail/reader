import type { CalendarInviteAnswer } from "@remit/api-openapi-types";
import {
	answeredInvitation,
	applyAnswer,
	calendarAddressOf,
	deleteCalendarObjectWrite,
	hasRecurrence,
	isConnected,
	isWaitingInvitation,
	parseCalendar,
	participationOf,
	prepareCalendarObject,
	selfIn,
	waitingInvitationName,
} from "@remit/calendar-service";
import type {
	AccountItem,
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarObjectName,
	CalendarSuggestionItem,
	CalendarWrite,
} from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import {
	AccountService,
	CalendarChangeKind,
	CalendarChangeState,
	CalendarInviteMethod,
	CalendarParticipation,
	CalendarSource,
} from "@remit/domain-enums";
import type { ProviderList } from "@remit/mail-oauth-service";
import { type CalendarOutcome, refuseCalendar } from "../handlers/calendar.js";
import {
	type CalendarEventDeps,
	commitConnected,
} from "../handlers/calendar-event.js";
import type { RemitClient } from "./data-client.js";

/** An event in a connected calendar. */
export interface ConnectedEvent {
	collection: CalendarCollectionItem;
	/**
	 * Null when Remit doesn't have the event. The provider can hide an invitation,
	 * or the person deleted the event and `change` still says so.
	 */
	object: CalendarObjectItem | null;
	/** What the provider still has to get. */
	change: CalendarChangeItem | null;
}

export interface AnswerPlace {
	/** Where the answer goes. Null when it stays in remit's own calendars. */
	connected: ConnectedEvent | null;
	/**
	 * An invitation that stands in for its event, with an earlier answer. It goes
	 * once there is a new answer in its place.
	 */
	replaced: ConnectedEvent | null;
	/** The open change that the card shows. */
	change: CalendarChangeItem | null;
}

type PlaceClient = Pick<
	RemitClient<never>,
	| "account"
	| "calendarCollection"
	| "calendarObject"
	| "calendarStore"
	| "mailbox"
	| "message"
	| "providers"
>;

const NOWHERE: AnswerPlace = {
	connected: null,
	replaced: null,
	change: null,
};

const HAS_ANSWER_LINE: ReadonlySet<string> = new Set([
	CalendarParticipation.NeedsAction,
	CalendarParticipation.Accepted,
	CalendarParticipation.Tentative,
	CalendarParticipation.Declined,
]);

/** The calendars at a provider that answer for the person, and are on. */
const answeringCalendars = async (
	providers: ProviderList,
	accounts: readonly AccountItem[],
	connected: readonly CalendarCollectionItem[],
): Promise<CalendarCollectionItem[]> => {
	const listed = new Map(
		(await providers()).map(({ provider }) => [provider.key, provider]),
	);
	return connected.filter((calendar) => {
		const account = accounts.find(
			({ accountId }) => accountId === calendar.accountId,
		);
		if (!account || account.deletedAt || calendar.readOnly) return false;
		return (
			calendar.subscriptionEnabled &&
			account.syncedServices.includes(AccountService.Calendar) &&
			listed
				.get(linkedProviderOf(account) ?? "")
				?.signIn.sameMailbox(account.email, calendar.remoteCalendarId) === true
		);
	});
};

const firstOf = async <T>(
	calendars: readonly CalendarCollectionItem[],
	find: (calendar: CalendarCollectionItem) => Promise<T | null>,
): Promise<T | null> => {
	for (const calendar of calendars) {
		const found = await find(calendar);
		if (found) return found;
	}
	return null;
};

/** The account that each of these mails came in on. */
const accountsOfMail = async (
	{ message, mailbox }: PlaceClient,
	messageIds: string[],
): Promise<Map<string, string | null>> => {
	const mails = await message.placesOf(messageIds);
	const folders = [...new Set(mails.map(({ listedIn }) => listedIn))];
	const accountOf = new Map(
		await Promise.all(
			folders.map(
				async (folder) =>
					[folder, await mailbox.resolveAccountId(folder)] as const,
			),
		),
	);
	return new Map(
		mails.map(({ messageId, listedIn }) => [
			messageId,
			accountOf.get(listedIn) ?? null,
		]),
	);
};

const uidOf = async ({
	baseIcalData,
}: CalendarChangeItem): Promise<string | undefined> => {
	const parsed = await parseCalendar(baseIcalData);
	return parsed.ok ? parsed.value.uid : undefined;
};

/**
 * Says of each of these invitations where an answer to it goes. Accept, maybe,
 * decline and taking an answer back all ask this before they write anything.
 *
 * - The event is in the person's calendar at a provider: it is a change there.
 * - An earlier answer put it in one of remit's own calendars: it stays there.
 * - The invitation came in on an account that syncs its calendar, and the
 *   provider hasn't refused it: it goes to the provider, which can hide the
 *   event until the person answers.
 * - Every other answer stays in remit's own calendars.
 *
 * What all of them need is read once, so each one reads only the events that are
 * there. Somebody without a connected calendar needs nothing more. An event that
 * is gone by the time it is read is a `CalendarOvertakenError`: decide again.
 */
export const answerPlaces = async (
	client: PlaceClient,
	accountConfigId: string,
	suggestions: readonly CalendarSuggestionItem[],
): Promise<(suggestion: CalendarSuggestionItem) => Promise<AnswerPlace>> => {
	const { calendarObject } = client;
	const collections =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	const connected = collections.filter(isConnected);
	if (connected.length === 0 || suggestions.length === 0) {
		return async () => NOWHERE;
	}
	const answering = await answeringCalendars(
		client.providers,
		await client.account.listAllByAccountConfig(accountConfigId),
		connected,
	);
	if (answering.length === 0) return async () => NOWHERE;
	const own = collections.filter(
		(collection) =>
			!isConnected(collection) &&
			collection.source !== CalendarSource.Subscribed,
	);
	const accountOf = await accountsOfMail(
		client,
		suggestions.map(({ messageId }) => messageId),
	);
	const names = await calendarObject.listNamesByUid(
		[...answering, ...own].map(({ calendarId }) => calendarId),
		suggestions.map(({ icalUid }) => icalUid),
	);
	// After the names, so an event that is deleted in between has its change here.
	const changes = await Promise.all(
		(await client.calendarStore.repos.calendarChange.list(accountConfigId)).map(
			async (change) => ({ change, icalUid: await uidOf(change) }),
		),
	);
	const namesIn = (
		{ calendarId }: CalendarCollectionItem,
		icalUid: string,
	): CalendarObjectName[] =>
		names.filter(
			(name) => name.calendarId === calendarId && name.icalUid === icalUid,
		);
	const readEvent = async (
		collection: CalendarCollectionItem,
		resourceName: string,
	) => {
		const object = await calendarObject.findByResourceName(
			collection.calendarId,
			resourceName,
		);
		// Its name was read just before. The job can move an answer in between.
		if (!object) throw new CalendarOvertakenError();
		const open = changes.find(
			({ change }) => change.calendarObjectId === object.calendarObjectId,
		);
		return { collection, object, change: open?.change ?? null };
	};

	const findIn = async (
		collection: CalendarCollectionItem,
		icalUid: string,
		recurs: boolean,
	): Promise<ConnectedEvent | null> => {
		const { calendarId } = collection;
		const held = namesIn(collection, icalUid).filter(
			({ resourceName }) => !isWaitingInvitation(resourceName),
		);
		for (const { resourceName, hasRecurrence } of held) {
			// One date of a series that the person was asked for by itself has its UID.
			if (hasRecurrence !== recurs) continue;
			const event = await readEvent(collection, resourceName);
			const parsed = await parseCalendar(event.object.icalData);
			if (!parsed.ok) continue;
			const stands = participationOf(
				parsed.value.master,
				selfIn(collection, new Set()),
			);
			if (HAS_ANSWER_LINE.has(stands)) return event;
		}
		// Such as a delete that the provider doesn't have yet.
		const other = changes.find(
			({ change, icalUid: changed }) =>
				change.calendarId === calendarId &&
				change.state === CalendarChangeState.Pending &&
				!isWaitingInvitation(change.resourceName) &&
				(changed === icalUid ||
					held.some(
						({ resourceName }) => resourceName === change.resourceName,
					)),
		);
		return other ? { collection, object: null, change: other.change } : null;
	};

	return async ({ icalUid, method, messageId, icalData }) => {
		const accountId = accountOf.get(messageId);
		const isAsked = (one: CalendarCollectionItem) =>
			one.accountId === accountId;
		const calendars = [
			...answering.filter(isAsked),
			...answering.filter((one) => !isAsked(one)),
		];
		const standIn = waitingInvitationName(icalUid);
		const waiting = await firstOf(calendars, async (collection) =>
			namesIn(collection, icalUid).some(
				({ resourceName }) => resourceName === standIn,
			)
				? readEvent(collection, standIn)
				: null,
		);
		// The cancellation of one date can't be read as an event, and the answer to
		// its series stays.
		const invitation = await parseCalendar(icalData);
		if (!invitation.ok) return NOWHERE;
		// The provider takes a cancelled event out by itself, but never had this one.
		if (method === CalendarInviteMethod.Cancel) {
			return { ...NOWHERE, replaced: waiting };
		}

		const recurs = hasRecurrence(invitation.value);
		const found = await firstOf(calendars, (collection) =>
			findIn(collection, icalUid, recurs),
		);
		if (found) {
			const change = found.change ?? waiting?.change ?? null;
			return { connected: found, replaced: waiting, change };
		}
		if (waiting) {
			return { connected: waiting, replaced: null, change: waiting.change };
		}
		const [collection] = calendars.filter(isAsked);
		if (
			!collection ||
			method !== CalendarInviteMethod.Request ||
			own.some((one) => namesIn(one, icalUid).length > 0) ||
			// The provider doesn't have it, as an earlier answer found out.
			changes.some(
				({ change }) =>
					change.calendarId === collection.calendarId &&
					change.resourceName === standIn &&
					change.state === CalendarChangeState.Refused,
			)
		) {
			return NOWHERE;
		}
		return {
			...NOWHERE,
			connected: { collection, object: null, change: null },
		};
	};
};

/** Takes an invitation that never got to the provider out of the calendar. */
export const removeWaiting = (
	waiting: ConnectedEvent | null,
): CalendarWrite[] => {
	if (!waiting?.object) return [];
	const { collection, object, change } = waiting;
	const { accountConfigId, calendarId } = collection;
	const { calendarObjectId } = object;
	const event = { accountConfigId, calendarObjectId };
	return [
		{ kind: "RequireConnectedCalendar", calendar: collection },
		{ kind: "RequireEvent", ...event, object, change },
		deleteCalendarObjectWrite({ ...event, calendarId }),
		{ kind: "DeleteChange", ...event },
	];
};

type AnswerDeps = Pick<
	CalendarEventDeps,
	"calendarStore" | "newId" | "pushChange"
>;

/** What an answer writes, and what it starts from when that isn't the event itself. */
interface AnsweredText {
	icalData: string;
	startsFrom?: string;
}

/**
 * The event with this answer on the person's own line.
 *
 * The event can have that answer already while the provider asks again, because
 * the organizer moved the event since. So the answer then starts from an open
 * question. The provider gets nothing twice: the job reads the event first.
 *
 * Taking back is for the answer that the card shows. Another one, that the
 * person gave at the provider since, stays.
 */
const answerOnEvent = async (
	{ remoteCalendarId, timezone }: CalendarCollectionItem,
	{ icalData }: CalendarObjectItem,
	shown: CalendarSuggestionItem["state"],
	answer: CalendarInviteAnswer | null,
): Promise<CalendarOutcome<AnsweredText | null>> => {
	const address = calendarAddressOf(remoteCalendarId);
	const parsed = await parseCalendar(icalData);
	if (!parsed.ok) return parsed;
	const says = participationOf(parsed.value.master, new Set([address]));
	if (answer === null && says !== shown) return { ok: true, value: null };
	const next = await applyAnswer(icalData, timezone, address, answer, "");
	if (!next.ok) return next;
	if (says !== answer) return { ok: true, value: { icalData: next.value } };
	const open = await applyAnswer(icalData, timezone, address, null, "");
	if (!open.ok) return open;
	return { ok: true, value: { icalData: next.value, startsFrom: open.value } };
};

/**
 * Makes an answer a change of the event in the connected calendar, or takes one
 * back for `null`. That never removes the event there. Gives the id of the event
 * that holds the answer, or `""` when there is none.
 *
 * It is an edit of the person's own line, so it waits for another open change of
 * the event as every edit does.
 */
export const answerConnected = async (
	deps: AnswerDeps,
	{ collection, object, change }: ConnectedEvent,
	suggestion: CalendarSuggestionItem,
	invited: string,
	answer: CalendarInviteAnswer | null,
): Promise<CalendarOutcome<string>> => {
	const { accountConfigId, calendarId, remoteCalendarId } = collection;
	if (!object && change) {
		return refuseCalendar(
			"ChangeOpen",
			"Another change of this event comes first.",
		);
	}
	let text: CalendarOutcome<AnsweredText | null>;
	if (object && !isWaitingInvitation(object.resourceName)) {
		text = await answerOnEvent(collection, object, suggestion.state, answer);
	} else if (answer === null) {
		const writes = removeWaiting({ collection, object, change });
		if (writes.length > 0) await deps.calendarStore.commit(writes);
		return { ok: true, value: "" };
	} else {
		const made = await answeredInvitation(
			suggestion,
			invited,
			calendarAddressOf(remoteCalendarId),
			answer,
		);
		text = made.ok ? { ok: true, value: { icalData: made.value } } : made;
	}
	if (!text.ok) return text;
	const resourceName =
		object?.resourceName ?? waitingInvitationName(suggestion.icalUid);
	const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
	if (!text.value) return { ok: true, value: calendarObjectId };
	const { icalData, startsFrom } = text.value;
	const write = await prepareCalendarObject(collection, {
		accountConfigId,
		calendarId,
		resourceName,
		icalData,
	});
	if (!write.ok) return write;
	const saved = await commitConnected(
		deps,
		collection,
		object,
		write.value,
		{
			kind: CalendarChangeKind.Put,
			recurrenceId: "",
			startsFrom,
		},
		[],
	);
	return saved.ok ? { ok: true, value: calendarObjectId } : saved;
};
