import {
	type CalendarSignIn,
	calendarSignInOf,
} from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import {
	atProvider,
	deleteCalendarObjectWrite,
	eventPartOf,
	eventWrite,
	isWaitingInvitation,
	mergeEventParts,
	putAtProvider,
	putChange,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import { CalendarChangeKind, CalendarChangeState } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	AnswerLostError,
	type RemotePart,
	type RemoteSaveResult,
} from "@remit/mail-oauth-service";
import { cardsAsIn, movedCards } from "./calendar-invitation.js";
import type { CalendarTokenOf } from "./calendar-token.js";

/** How often a commit is decided again when a read or an edit was first. */
const TRIES = 5;
const REASON_MAX_LENGTH = 512;

/**
 * The edit is second in line, and has not failed. Its job comes back to the queue
 * until the earlier change of the same event is settled.
 */
export class EarlierChangeError extends Error {
	name = "EarlierChangeError";
}

/** What settling a change needs of a host's client. */
export type CalendarChangeClient = Pick<
	RemitClient<never>,
	"account" | "calendarCollection" | "calendarStore" | "providers"
>;

export type ChangeAddress = Pick<
	PushCalendarChangeEvent,
	"accountId" | "accountConfigId" | "calendarObjectId" | "changeId"
>;

/** A pending change with everything it is decided on, as it was read. */
interface OpenChange {
	change: CalendarChangeItem;
	calendar: CalendarCollectionItem;
	object: CalendarObjectItem | null;
	/** Undefined once the sign-in ended or the account syncs no calendars. */
	signIn: CalendarSignIn | undefined;
}

/**
 * The open change that this job is for. That is also a newer edit of the same
 * event that was made while the change of this job was on its way. Null when the
 * change arrived, was put back, or gave way to an edit with a job of its own.
 */
const findOpenChange = async (
	{
		account,
		calendarCollection,
		calendarStore,
		providers,
	}: CalendarChangeClient,
	{ accountId, accountConfigId, calendarObjectId, changeId }: ChangeAddress,
): Promise<OpenChange | null> => {
	const { calendarChange, calendarObject } = calendarStore.repos;
	const change = await calendarChange.find(accountConfigId, calendarObjectId);
	if (change?.state !== CalendarChangeState.Pending) return null;
	if (![change.changeId, change.attempt?.changeId].includes(changeId))
		return null;
	const { calendarId } = change;
	const calendar = (
		await calendarCollection.listByAccountConfig(accountConfigId)
	).find((one) => one.calendarId === calendarId);
	if (!calendar) return null;
	const [owner] = await account.get([accountId]);
	return {
		change,
		calendar,
		object: await calendarObject.find(calendarId, calendarObjectId),
		signIn: owner && (await calendarSignInOf(owner, providers)),
	};
};

/**
 * Commits what `decide` makes of the change as it is stored now, and decides
 * again when a read or an edit was first. Null when there is nothing to do.
 */
const settle = async (
	client: CalendarChangeClient,
	address: ChangeAddress,
	decide: (open: OpenChange) => Promise<CalendarWrite[]>,
): Promise<OpenChange | null> => {
	for (let left = TRIES; ; left -= 1) {
		const open = await findOpenChange(client, address);
		if (!open) return null;
		const { change, calendar, object, signIn } = open;
		const { accountConfigId, calendarObjectId } = change;
		const event = { accountConfigId, calendarObjectId };
		const writes = await decide(open);
		try {
			await client.calendarStore.commit([
				// Without a sign-in nothing goes out, and a change is only put back.
				...(signIn
					? [{ kind: "RequireConnectedCalendar", calendar } as const]
					: []),
				{ kind: "RequireEvent", ...event, object, change },
				...writes,
			]);
			return open;
		} catch (error) {
			if (!(error instanceof CalendarOvertakenError) || left === 1) throw error;
		}
	}
};

type Refusal = Extract<RemoteSaveResult, { kind: "Refused" }>;

const isStandIn = ({ resourceName }: CalendarChangeItem): boolean =>
	isWaitingInvitation(resourceName);

const stored = <T>(
	result: { ok: true; value: T } | { ok: false; error: { code: string } },
): T => {
	if (result.ok) return result.value;
	throw new Error(`an event can't be stored: ${result.error.code}`);
};

const fullRead = ({ calendar }: OpenChange): CalendarWrite => ({
	kind: "EmptySyncCursor",
	accountConfigId: calendar.accountConfigId,
	calendarId: calendar.calendarId,
});

/**
 * Puts the event back to what the provider has, with the reason. Nothing sends
 * the change again after that. When it did arrive, the next read shows it.
 *
 * That can be a newer edit too, while the mark of this job is on it. Gives the
 * calendar that has to be read after it, or "" for none. Exported for a host whose
 * dead-letter consumer settles a job that was cut off in its last delivery.
 */
export const putChangeBack = async (
	client: CalendarChangeClient,
	address: ChangeAddress,
	refusal?: Pick<Refusal, "reason" | "part"> & { sentBefore: boolean },
): Promise<string> => {
	const putBack = await settle(client, address, async (open) => {
		const { change, calendar, object, signIn } = open;
		const { accountConfigId, calendarObjectId } = change;
		const why =
			refusal?.reason ??
			(!signIn
				? "The sign-in for this calendar has ended."
				: calendar.subscriptionEnabled
					? `${signIn.name} didn't answer.`
					: "This calendar is turned off.");
		const { part } = refusal ?? {};
		// A date can read as its series makes it, and then it is no part of its own.
		const isWhole = part?.at.recurrenceId === "" && !isStandIn(change);
		const base = isWhole
			? stored(
					await mergeEventParts(atProvider(open), [part], calendar.timezone),
				).icalData
			: part === null && change.recurrenceId === ""
				? null
				: atProvider(open);
		// A new event that was deleted again is gone on both sides.
		if (base === null && !object) {
			return [{ kind: "DeleteChange", accountConfigId, calendarObjectId }];
		}
		const { attempt, ...rest } = change;
		return [
			putChange({
				...rest,
				...(refusal && !refusal.sentBefore && { attempt }),
				state: CalendarChangeState.PutBack,
				icalData: object?.icalData ?? "",
				reason: why.slice(0, REASON_MAX_LENGTH),
			}),
			stored(await eventWrite(calendar, change.resourceName, base)),
			...(await cardsAsIn(client.calendarStore, change, calendar, base ?? "")),
		];
	});
	return putBack?.calendar.calendarId ?? "";
};

/** What a job sent of a change, or found back at the provider. */
interface Sent extends Pick<CalendarChangeItem, "changeId" | "recurrenceId"> {
	icalData: string;
}

/** Stores what the provider has now, and takes the change of this job away. */
const takeOver = async (
	client: CalendarChangeClient,
	open: OpenChange,
	{ changeId, recurrenceId, icalData: sent }: Sent,
	part: RemotePart | null,
): Promise<CalendarWrite[]> => {
	const { change, calendar, object } = open;
	const { accountConfigId, calendarId, calendarObjectId } = change;
	const { calendarChange, calendarObject } = client.calendarStore.repos;
	const { resourceName } = change;
	const isDone = change.changeId === changeId;
	const { attempt: _, ...newer } = change;
	const at = { calendarId: "", eventId: resourceName, recurrenceId };
	const gone = { at, state: "Cancelled" as const, icalData: "" };
	const isUnknownDate = !part && recurrenceId !== "";
	const parts = isUnknownDate ? [] : [part ?? gone];
	const eventId = part?.at.eventId ?? resourceName;
	const merge = async (base: string | null) =>
		stored(await mergeEventParts(base, parts, calendar.timezone));

	if (eventId !== resourceName) {
		// Another answer was given meanwhile, and goes out the same way.
		if (!isDone) return [putChange({ ...newer, baseIcalData: sent })];
		// The invitation stood in for this event until the provider found it.
		const id = deriveCalendarObjectId(calendarId, eventId);
		const event = {
			object: await calendarObject.find(calendarId, id),
			change: await calendarChange.find(accountConfigId, id),
		};
		const { icalData } = await merge(atProvider(event));
		const removed = { accountConfigId, calendarId, calendarObjectId };
		return [
			{ kind: "RequireEvent", accountConfigId, calendarObjectId: id, ...event },
			stored(await putAtProvider(calendar, eventId, event, icalData)),
			...(object ? [deleteCalendarObjectWrite(removed)] : []),
			{ kind: "DeleteChange", ...removed },
			...(await movedCards(
				client.calendarStore,
				accountConfigId,
				calendarObjectId,
				id,
			)),
		];
	}
	const { icalData, needsFullRead } = await merge(atProvider(open));
	const dates = needsFullRead || isUnknownDate ? [fullRead(open)] : [];
	if (isDone) {
		return [
			stored(await eventWrite(calendar, resourceName, icalData)),
			{ kind: "DeleteChange", accountConfigId, calendarObjectId },
			...dates,
		];
	}
	// A newer edit was made meanwhile. One of the same part starts from what this
	// job left there, and any other is a delete of the whole event.
	const isSamePart = change.recurrenceId === recurrenceId;
	return [
		putChange({
			...newer,
			...(isSamePart && { baseIcalData: sent }),
			icalData: icalData ?? "",
		}),
		...dates,
	];
};

export interface CalendarChangeSender {
	client: CalendarChangeClient;
	tokenOf: CalendarTokenOf;
	log: Logger;
}

/**
 * Sends one change to its provider. Gives the calendar that has to be read after
 * it, or "" for none.
 *
 * The change gets a mark before it leaves. Whoever finds the mark of the same
 * change knows that an answer got lost: the provider then only looks if the
 * change is there, and never gets it twice. The mark goes again when the
 * provider surely did nothing, as with an access token that it refuses.
 */
export const sendOpenChange = async (
	{ client, tokenOf, log }: CalendarChangeSender,
	address: ChangeAddress,
): Promise<string> => {
	const { changeId } = address;
	const found = await findOpenChange(client, address);
	if (!found) return "";
	if (!found.signIn || !found.calendar.subscriptionEnabled) {
		await putChangeBack(client, address);
		return "";
	}
	const { calendar: provider, name } = found.signIn;
	const token = await tokenOf(found.signIn);
	let sentBefore = false;
	const open = await settle(client, address, async ({ change }) => {
		sentBefore = change.attempt?.changeId === changeId;
		if (change.attempt && !sentBefore) {
			throw new EarlierChangeError(
				"An earlier change of this event is on its way",
			);
		}
		return [putChange({ ...change, attempt: { changeId } })];
	});
	if (!open) return "";
	const { change, calendar, object } = open;
	const { recurrenceId, resourceName, kind } = change;
	if (kind === CalendarChangeKind.Put && !object) {
		throw new Error("only the person's own delete takes an event away");
	}
	const icalData =
		kind === CalendarChangeKind.Delete || !object
			? ""
			: stored(
					await eventPartOf(object.icalData, calendar.timezone, recurrenceId),
				);
	const result = await provider
		.save(token, {
			at: {
				calendarId: calendar.remoteCalendarId,
				eventId: isStandIn(change) ? "" : resourceName,
				recurrenceId,
			},
			was: change.baseIcalData,
			icalData,
			sentBefore,
		})
		.catch(async (error: unknown) => {
			if (!sentBefore && !(error instanceof AnswerLostError)) {
				await settle(client, address, async ({ change: marked }) => {
					const { attempt: _, ...rest } = marked;
					return [putChange(rest)];
				});
			}
			throw error;
		});
	const { calendarId } = change;
	log.info(
		{ calendarId, changeId, result: result.kind, sentBefore },
		`${name} answered a change of a connected calendar`,
	);
	if (result.kind === "Refused") {
		await putChangeBack(client, address, { ...result, sentBefore });
	} else {
		const { part } = result;
		// A new event that was only looked for can lack an edit that was made since,
		// and that edit has to go out.
		const isFoundBack = sentBefore && change.baseIcalData === "";
		const left = isFoundBack && part ? part.icalData : icalData;
		await settle(client, address, (now) =>
			takeOver(client, now, { changeId, recurrenceId, icalData: left }, part),
		);
	}
	return calendarId;
};
