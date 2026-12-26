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
	CalendarSuggestionItem,
	CalendarWrite,
} from "@remit/data-ports";
import { linkedProviderOf } from "@remit/data-ports/account-sign-in";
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

const accountOfMail = async (
	{ message, mailbox }: PlaceClient,
	messageId: string,
): Promise<string | null> => {
	const [mail] = await message.get([messageId]);
	return mail ? mailbox.resolveAccountId(mail.mailboxId) : null;
};

const uidOf = async ({
	baseIcalData,
}: CalendarChangeItem): Promise<string | undefined> => {
	const parsed = await parseCalendar(baseIcalData);
	return parsed.ok ? parsed.value.uid : undefined;
};

/**
 * Says of each invitation where an answer to it goes. Accept, maybe, decline and
 * taking an answer back all ask this before they write anything.
 *
 * - The event is in the person's calendar at a provider: it is a change there.
 * - An earlier answer put it in one of remit's own calendars: it stays there.
 * - The invitation came in on an account that syncs its calendar, and the
 *   provider hasn't refused it: it goes to the provider, which can hide the
 *   event until the person answers.
 * - Every other answer stays in remit's own calendars.
 *
 * It is one function for a whole list, so what all of them need is read once,
 * and nothing more for somebody without a connected calendar.
 */
export const answerPlaces = async (
	client: PlaceClient,
	accountConfigId: string,
): Promise<(suggestion: CalendarSuggestionItem) => Promise<AnswerPlace>> => {
	const { calendarObject } = client;
	const { calendarChange } = client.calendarStore.repos;
	const collections =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	const connected = collections.filter(isConnected);
	if (connected.length === 0) return async () => NOWHERE;
	const answering = await answeringCalendars(
		client.providers,
		await client.account.listAllByAccountConfig(accountConfigId),
		connected,
	);
	if (answering.length === 0) return async () => NOWHERE;
	const changes = await calendarChange.list(accountConfigId);
	const changeOf = (object: CalendarObjectItem) =>
		changes.find(
			({ calendarObjectId }) => calendarObjectId === object.calendarObjectId,
		) ?? null;

	const findIn = async (
		collection: CalendarCollectionItem,
		icalUid: string,
		recurs: boolean,
	): Promise<ConnectedEvent | null> => {
		const { calendarId } = collection;
		const held = (
			await calendarObject.listByUidPrefix(calendarId, icalUid)
		).filter(
			(object) =>
				object.icalUid === icalUid && !isWaitingInvitation(object.resourceName),
		);
		for (const object of held) {
			// One date of a series that the person was asked for by itself has its UID.
			if (object.hasRecurrence !== recurs) continue;
			const parsed = await parseCalendar(object.icalData);
			if (!parsed.ok) continue;
			const stands = participationOf(
				parsed.value.master,
				selfIn(collection, new Set()),
			);
			if (!HAS_ANSWER_LINE.has(stands)) continue;
			return { collection, object, change: changeOf(object) };
		}
		// Such as a delete that the provider doesn't have yet.
		for (const change of changes) {
			if (change.calendarId !== calendarId) continue;
			if (isWaitingInvitation(change.resourceName)) continue;
			const isHeld = held.some(
				({ calendarObjectId }) => calendarObjectId === change.calendarObjectId,
			);
			if (isHeld || (await uidOf(change)) === icalUid) {
				return { collection, object: null, change };
			}
		}
		return null;
	};

	const isInOwnCalendar = async (icalUid: string): Promise<boolean> => {
		const own = collections.filter(
			(collection) =>
				!isConnected(collection) &&
				collection.source !== CalendarSource.Subscribed,
		);
		for (const { calendarId } of own) {
			if (await calendarObject.findByUid(calendarId, icalUid)) return true;
		}
		return false;
	};

	return async (suggestion) => {
		const { icalUid, method, messageId } = suggestion;
		// The provider takes a cancelled event out by itself.
		if (method === CalendarInviteMethod.Cancel) return NOWHERE;
		const invitation = await parseCalendar(suggestion.icalData);
		if (!invitation.ok) return NOWHERE;

		const accountId = await accountOfMail(client, messageId);
		const isAsked = (one: CalendarCollectionItem) =>
			one.accountId === accountId;
		const calendars = [
			...answering.filter(isAsked),
			...answering.filter((one) => !isAsked(one)),
		];
		const waiting = await firstOf(calendars, async (collection) => {
			const object = await calendarObject.findByResourceName(
				collection.calendarId,
				waitingInvitationName(icalUid),
			);
			return object && { collection, object, change: changeOf(object) };
		});
		const isRefused = waiting?.change?.state === CalendarChangeState.Refused;
		const recurs = hasRecurrence(invitation.value);
		const found = await firstOf(calendars, (collection) =>
			findIn(collection, icalUid, recurs),
		);
		if (found) {
			const earlier = isRefused ? null : (waiting?.change ?? null);
			const change = found.change ?? earlier;
			return { connected: found, replaced: waiting, change };
		}
		if (waiting) {
			const { change } = waiting;
			return isRefused
				? { connected: null, replaced: waiting, change }
				: { connected: waiting, replaced: null, change };
		}
		const [collection] = calendars.filter(isAsked);
		if (
			!collection ||
			method !== CalendarInviteMethod.Request ||
			(await isInOwnCalendar(icalUid))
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
	const saved = await commitConnected(deps, collection, object, write.value, {
		kind: CalendarChangeKind.Put,
		recurrenceId: "",
		startsFrom,
	});
	return saved.ok ? { ok: true, value: calendarObjectId } : saved;
};
