import {
	type CalendarSignIn,
	calendarSignInOf,
} from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import {
	changedAtProvider,
	compareEventVersions,
	deleteCalendarObjectWrite,
	type EventPart,
	isWaitingInvitation,
	mergeEventParts,
	prepareCalendarObject,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
} from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import {
	deriveCalendarWriteId,
	deriveCalendarWriter,
} from "@remit/data-ports/id";
import { CalendarChangeKind, CalendarChangeState } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import type {
	PartAddress,
	RemotePart,
	RemoteWrite,
	RemoteWriteResult,
} from "@remit/mail-oauth-service";
import {
	landedOn,
	ownWriteIn,
	putChange,
	reasonFor,
	withoutGuestsOf,
} from "./calendar-change.js";
import {
	cardsAsIn,
	invitationUidOf,
	movedCards,
	type SoughtInvitation,
	seekInvitation,
} from "./calendar-invitation.js";
import type { CalendarTokenOf } from "./calendar-token.js";

/** An event that keeps changing goes back to the queue, so other jobs get their turn. */
const MAX_PASSES = 10;

type Attempt = NonNullable<CalendarChangeItem["attempt"]>;

/** By how much the clocks of remit and a provider may differ. */
const CLOCKS_DIFFER_MS = 5 * 60_000;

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
 * The open change of the event of a job. An answer to an invitation moves to the
 * event once that is found, with the same `changeId`, and its job still names
 * the invitation.
 */
export const findChangeOf = async (
	{ repos }: Pick<CalendarChangeClient["calendarStore"], "repos">,
	{ accountId, accountConfigId, calendarObjectId, changeId }: ChangeAddress,
): Promise<CalendarChangeItem | null> => {
	const { calendarChange } = repos;
	const change = await calendarChange.find(accountConfigId, calendarObjectId);
	if (change) return change;
	const changes = await calendarChange.list(accountConfigId, accountId);
	return changes.find((one) => one.changeId === changeId) ?? null;
};

/** Null when there is nothing left to do: the change arrived, or was put back. */
const findOpenChange = async (
	{
		account,
		calendarCollection,
		calendarStore,
		providers,
	}: CalendarChangeClient,
	address: ChangeAddress,
): Promise<OpenChange | null> => {
	const { accountId, accountConfigId } = address;
	const change = await findChangeOf(calendarStore, address);
	if (change?.state !== CalendarChangeState.Pending) return null;
	const [owner] = await account.get([accountId]);
	const signIn = owner && (await calendarSignInOf(owner, providers));
	const calendar = (
		await calendarCollection.listByAccountConfig(accountConfigId)
	).find(({ calendarId }) => calendarId === change.calendarId);
	if (!calendar) return null;
	const object = await calendarStore.repos.calendarObject.find(
		calendar.calendarId,
		change.calendarObjectId,
	);
	return { change, calendar, object, signIn };
};

/** False when something that was read changed since. Nothing was written then. */
const commitAsRead = async (
	client: CalendarChangeClient,
	{ change, calendar, object, signIn }: OpenChange,
	writes: readonly CalendarWrite[],
): Promise<boolean> => {
	const { accountConfigId, calendarObjectId } = change;
	return client.calendarStore
		.commit([
			// Without a sign-in nothing goes out, and a change is only put back.
			...(signIn
				? [{ kind: "RequireConnectedCalendar", calendar } as const]
				: []),
			{
				kind: "RequireEvent",
				accountConfigId,
				calendarObjectId,
				object,
				change,
			},
			...writes,
		])
		.then(
			() => true,
			(error: unknown) => {
				if (error instanceof CalendarOvertakenError) return false;
				throw error;
			},
		);
};

const readInFull = ({ change }: OpenChange): CalendarWrite => ({
	kind: "EmptySyncCursor",
	accountConfigId: change.accountConfigId,
	calendarId: change.calendarId,
});

/** The event with these parts of it, and a full read when only that has its dates right. */
const storeParts = async (
	open: OpenChange,
	parts: readonly EventPart[],
	log: Logger,
): Promise<CalendarWrite[]> => {
	const { calendar, object, change } = open;
	const { accountConfigId, calendarId, calendarObjectId, resourceName } =
		change;
	const refused = (reason: string): CalendarWrite[] => {
		log.warn(
			{ calendarId, calendarObjectId, reason },
			"An event of a connected calendar could not be stored as the provider has it",
		);
		return [readInFull(open)];
	};
	const merged = await mergeEventParts(
		object?.icalData ?? null,
		parts,
		calendar.timezone,
	);
	if (!merged.ok) return refused(merged.error.code);
	const { icalData, needsFullRead } = merged.value;
	const dates = needsFullRead ? [readInFull(open)] : [];
	if (icalData === null) {
		const event = { accountConfigId, calendarId, calendarObjectId };
		return object ? [deleteCalendarObjectWrite(event), ...dates] : dates;
	}
	const event = { accountConfigId, calendarId, resourceName, icalData };
	const prepared = await prepareCalendarObject(calendar, event);
	if (!prepared.ok) return refused(prepared.error.code);
	return [prepared.value, ...dates];
};

/** Whether a series falls on other dates than the person saw. Its own dates may have moved along. */
const hasMoved = async (
	{ change, calendar }: OpenChange,
	part: RemotePart | null,
): Promise<boolean> => {
	const { baseIcalData, recurrenceId } = change;
	if (!part || baseIcalData === "" || recurrenceId !== "") return false;
	const merged = await mergeEventParts(baseIcalData, [part], calendar.timezone);
	return !merged.ok || merged.value.needsFullRead;
};

/**
 * Puts a change back where the provider's version can't be read now. The
 * calendar shows what the person saw before the change, so a new event goes and
 * a deleted one comes back. The next read brings what the provider has.
 */
const putBackUnread = async (
	client: CalendarChangeClient,
	open: OpenChange,
	reason: string,
	log: Logger,
): Promise<CalendarWrite[]> => {
	const { change } = open;
	const {
		recurrenceId,
		resourceName: eventId,
		baseIcalData: lastSeen,
	} = change;
	const at = { calendarId: "", eventId, recurrenceId };
	return [
		putChange({
			...change,
			state: CalendarChangeState.Unconfirmed,
			reason: await reasonFor(change, reason),
		}),
		...(await storeParts(
			open,
			[
				lastSeen
					? { at, state: "Present", icalData: lastSeen }
					: { at, state: "Cancelled", icalData: "" },
			],
			log,
		)),
		...(await cardsAsIn(client.calendarStore, change, open.calendar, lastSeen)),
		// Only a full read takes out a date that the provider keeps no part for.
		...(recurrenceId === "" ? [] : [readInFull(open)]),
	];
};

/** What an answer to an invitation becomes, once its event was looked up. */
const answerWrites = async (
	client: CalendarChangeClient,
	waiting: OpenChange,
	sought: SoughtInvitation,
	log: Logger,
): Promise<CalendarWrite[]> => {
	const { change, object: standIn } = waiting;
	const { accountConfigId, calendarId, calendarObjectId } = change;
	const removed = { accountConfigId, calendarObjectId };
	if (sought.kind === "PutBack") {
		const { state, reason } = sought;
		return [
			putChange({ ...change, state, reason }),
			...(standIn
				? [deleteCalendarObjectWrite({ ...removed, calendarId })]
				: []),
			...(await cardsAsIn(client.calendarStore, change, waiting.calendar, "")),
		];
	}
	const { event, part } = sought;
	const { object, open } = event;
	const moved = { ...waiting, object, change: event.change };
	const { icalData } = event.change;
	return [
		{
			kind: "RequireEvent",
			accountConfigId,
			calendarObjectId: event.calendarObjectId,
			object,
			change: open,
		},
		deleteCalendarObjectWrite({ ...removed, calendarId }),
		{ kind: "DeleteChange", ...removed },
		...(sought.kind === "Move"
			? [
					putChange(event.change),
					...(await storeParts(moved, [{ ...part, icalData }], log)),
				]
			: []),
		...(await movedCards(
			client.calendarStore,
			accountConfigId,
			calendarObjectId,
			event.calendarObjectId,
			event.answer,
		)),
	];
};

/** What the next write of a change says. */
const textToSend = async ({
	kind,
	baseIcalData,
	icalData,
}: CalendarChangeItem): Promise<string> => {
	if (kind === CalendarChangeKind.Delete) return "";
	return baseIcalData === "" ? withoutGuestsOf(icalData) : icalData;
};

/** What the provider said to the last write of this run. */
interface Answer {
	attempt: Attempt;
	result: RemoteWriteResult;
}

/** The provider takes one write with this id at most over this version. */
const copyOf = ({ writeId, version }: Attempt): string =>
	`${writeId} ${version}`;

/**
 * Whether the provider's event with this id was deleted before the person made
 * the new one. A deletion after that can be of the event that this change made,
 * also when the database was put back since, so nothing is made again then.
 */
const wasDeletedBefore = (
	{ createdAt }: CalendarChangeItem,
	{ state, version, changedAt = Number.NaN }: RemotePart,
): boolean =>
	state === "Cancelled" &&
	version !== "" &&
	changedAt + CLOCKS_DIFFER_MS < createdAt;

type Step =
	| { kind: "Settle" }
	| { kind: "PutBack"; state: CalendarChangeItem["state"]; reason: string }
	| { kind: "Send"; attempt: Attempt };

interface Decision {
	/** The change with everything taken out of it that is settled. */
	change: CalendarChangeItem;
	step: Step;
}

/**
 * What to do with a change, now that the provider has this part. It writes
 * nothing. docs/architecture/imap-mutations.md has the rules.
 */
const decide = async (
	{ change: open, calendar }: OpenChange,
	signIn: CalendarSignIn,
	part: RemotePart | null,
	answer: Answer | null,
): Promise<Decision> => {
	const { timezone } = calendar;
	const { name } = signIn;
	const isGone = part?.state !== "Present";
	const landed = part && (await landedOn(open, part));
	const { attempt, ...rest } = open;
	const change = landed ? { ...rest, baseIcalData: landed.baseIcalData } : rest;
	const { kind, icalData, baseIcalData, recurrenceId } = change;

	const settle = (): Decision => ({ change, step: { kind: "Settle" } });
	const putBack = async (
		reason: string,
		state: CalendarChangeItem["state"] = CalendarChangeState.Conflict,
	): Promise<Decision> => ({
		change,
		step: { kind: "PutBack", state, reason: await reasonFor(change, reason) },
	});
	const send = async (version: string): Promise<Decision> => {
		const text = await textToSend(change);
		const writeId = deriveCalendarWriteId(change.changeId, text);
		return {
			change,
			step: {
				kind: "Send",
				attempt: { writeId, version, icalData: text, sentAgain: false },
			},
		};
	};

	if (landed?.isWhole) return settle();
	// The person took back a delete whose answer never came. It isn't repeated.
	const isTakenBack =
		kind === CalendarChangeKind.Put && attempt?.icalData === "";
	if (isTakenBack && icalData === open.baseIcalData) {
		if (!isGone) return settle();
		const { step } = await putBack("Your own delete did arrive.");
		return { change: { ...change, baseIcalData: "" }, step };
	}
	let unknown = "";
	const isAnswered =
		attempt && answer !== null && copyOf(answer.attempt) === copyOf(attempt);
	const said = isAnswered ? answer.result : null;
	// Of a new event the provider can take the event and refuse its guests.
	if (attempt && (!landed || said?.kind === "Refused")) {
		if (said?.kind === "Refused") {
			// What goes out next can be one that the provider takes.
			const isWhole = attempt.icalData === (await textToSend(change));
			if (isWhole) return putBack(said.reason, CalendarChangeState.Refused);
		} else if (said?.kind !== "Stale" || attempt.sentAgain) {
			// The write that makes a new event out of a deleted one.
			const isRemake =
				isGone &&
				said?.kind !== "Gone" &&
				baseIcalData === "" &&
				attempt.icalData !== "";
			const isUntouched =
				attempt.version === ""
					? part === null
					: (!isGone || isRemake) && part?.version === attempt.version;
			// Of a save and the delete after it the provider takes one, so only the delete goes.
			const isOvertaken =
				kind === CalendarChangeKind.Delete &&
				!isRemake &&
				attempt.version !== "" &&
				attempt.icalData !== "";
			if (isUntouched && !isOvertaken && !isTakenBack) {
				const again = { ...attempt, sentAgain: true };
				return { change, step: { kind: "Send", attempt: again } };
			}
			if (!isUntouched) {
				unknown = `${name}'s answer got lost, so Remit can't tell if your change arrived.`;
			}
		}
	}
	const known =
		baseIcalData &&
		ownWriteIn(change, signIn.calendar.writtenByOf(baseIcalData));
	const last = part ? ownWriteIn(change, part.writtenBy) : "";
	if (!landed && last !== "" && last !== known) {
		// A later write of this account, which a database that was put back lost.
		unknown ||= `Remit can't tell if your change already arrived at ${name}.`;
	}

	if (kind === CalendarChangeKind.Delete) {
		if (isGone) return settle();
		if (unknown) return putBack(unknown);
		const changed = await changedAtProvider(
			{ before: baseIcalData, theirs: part.icalData },
			timezone,
		);
		return changed.ok && changed.value.length === 0
			? send(part.version)
			: putBack(`This event also changed at ${name}.`);
	}

	if (icalData === baseIcalData) return settle();
	if (isGone) {
		const isNew = baseIcalData === "" && recurrenceId === "";
		if (isNew && !part) return send("");
		const canRemake =
			isNew && !attempt && part && wasDeletedBefore(change, part);
		return canRemake
			? send(part.version)
			: putBack(`This event was deleted at ${name}.`);
	}
	const compared = await compareEventVersions(
		{
			before: baseIcalData || part.icalData,
			mine: icalData,
			theirs: part.icalData,
		},
		timezone,
	);
	if (!compared.ok) {
		return putBack(
			`Remit can't read this event at ${name}.`,
			CalendarChangeState.Unconfirmed,
		);
	}
	const waiting = compared.value.filter(({ outcome }) => outcome !== "Landed");
	if (waiting.length === 0) return settle();
	if (unknown) return putBack(unknown);
	if (baseIcalData === "") return putBack(`This event is already at ${name}.`);
	return waiting.some(({ outcome }) => outcome === "Conflict")
		? putBack(`This event also changed at ${name}.`)
		: send(part.version);
};

/** The request for an attempt. A repeat of it is the same request. */
const writeOf = async (
	{ calendar }: OpenChange,
	{ accountId, kind, baseIcalData }: CalendarChangeItem,
	{ writeId, version, icalData }: Attempt,
	at: PartAddress,
	read: RemotePart | null,
): Promise<RemoteWrite> => {
	const signature = { writer: deriveCalendarWriter(accountId), writeId };
	if (version === "" || read?.state === "Cancelled") {
		return { kind: "Create", ...signature, at, icalData, deleted: read };
	}
	if (!read)
		throw new Error("a save and a delete name the version they replace");
	if (icalData === "") {
		if (kind !== CalendarChangeKind.Delete) {
			throw new Error("only the person's own delete takes an event away");
		}
		return { kind: "Delete", ...signature, read };
	}
	const compared = await compareEventVersions(
		{ before: baseIcalData, mine: icalData, theirs: read.icalData },
		calendar.timezone,
	);
	if (!compared.ok) throw new Error(compared.error.code);
	const changed = compared.value
		.filter(({ outcome }) => outcome === "Send")
		.map(({ field }) => field);
	return { kind: "Save", ...signature, read, icalData, changed };
};

export interface CalendarChangeSender {
	client: CalendarChangeClient;
	tokenOf: CalendarTokenOf;
	log: Logger;
}

/**
 * Sends the open change of an event to its provider, until nothing of it is left
 * or it is put back. True when the calendar has to be read after it.
 *
 * An answer to an invitation that remit had no event for goes to that event
 * first. The provider also finds one that it hides until the person answers.
 *
 * Each write is stored before it leaves, in a commit that holds only while the
 * change, the event, the calendar and the account are as they were read. So an
 * edit that was taken back sends nothing, and of two jobs one wins. The other
 * reads again and sees the attempt.
 *
 * Every write goes out at most once per run. When the provider then still shows
 * the event as it was, this rejects and the queue offers the job again. It also
 * rejects when there is no answer, and then the attempt stays for the next run,
 * or when the event keeps changing.
 */
export const sendOpenChange = async (
	{ client, tokenOf, log }: CalendarChangeSender,
	address: ChangeAddress,
): Promise<boolean> => {
	const sent = new Set<string>();
	let answer: Answer | null = null;
	let known: RemotePart | null = null;
	let hasLanded = false;
	for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
		const open = await findOpenChange(client, address);
		if (!open) return hasLanded;
		const { change: before, calendar, signIn } = open;
		if (!signIn || !calendar.subscriptionEnabled) {
			await putChangeBack(client, address, log);
			return false;
		}
		const at: PartAddress = {
			calendarId: calendar.remoteCalendarId,
			eventId: before.resourceName,
			recurrenceId: before.recurrenceId,
		};
		const token = await tokenOf(signIn);
		if (isWaitingInvitation(before.resourceName)) {
			const sought = await seekInvitation(
				client.calendarStore,
				calendar,
				before,
				await signIn.calendar.findInvitation(
					token,
					await invitationUidOf(before),
					"",
				),
				signIn.name,
			);
			const writes = await answerWrites(client, open, sought, log);
			if (!(await commitAsRead(client, open, writes))) continue;
			if (sought.kind !== "Move") return false;
			known = sought.part;
			continue;
		}
		const part = known ?? (await signIn.calendar.readPart(token, at));
		known = null;
		if (part?.state === "Unreadable") {
			const writes = await putBackUnread(
				client,
				open,
				`Remit can't read this event at ${signIn.name}.`,
				log,
			);
			if (await commitAsRead(client, open, writes)) return true;
			continue;
		}

		const { change, step } = await decide(open, signIn, part, answer);
		const isPartDone = change.baseIcalData !== before.baseIcalData;
		// Only a full read knows that a date whose delete was taken back isn't apart.
		const isDateKept =
			step.kind === "Settle" &&
			before.recurrenceId !== "" &&
			before.kind === CalendarChangeKind.Put &&
			before.attempt?.icalData === "";
		const dates =
			isDateKept ||
			((step.kind === "Settle" || isPartDone) && (await hasMoved(open, part)))
				? [readInFull(open)]
				: [];
		log.info(
			{
				calendarId: change.calendarId,
				changeId: change.changeId,
				step: step.kind,
			},
			"Decided on a change of a connected calendar",
		);

		if (step.kind === "Settle") {
			const { accountConfigId, calendarObjectId } = change;
			const writes = await storeParts(open, part ? [part] : [], log);
			const done = { accountConfigId, calendarObjectId };
			writes.push({ kind: "DeleteChange", ...done }, ...dates);
			if (await commitAsRead(client, open, writes)) return true;
			continue;
		}

		if (step.kind === "PutBack") {
			const { state, reason } = step;
			const isThere = part?.state === "Present";
			const back = {
				...change,
				...(!isThere && { baseIcalData: "" }),
				state,
				reason,
			};
			const gone: RemotePart = {
				at,
				state: "Cancelled",
				icalData: "",
				version: "",
				writtenBy: {},
				original: null,
			};
			const writes = [
				putChange(back),
				...(await storeParts(open, [part ?? gone], log)),
				...(await cardsAsIn(
					client.calendarStore,
					change,
					calendar,
					isThere ? part.icalData : "",
				)),
				...dates,
				// Only a full read takes out a date that the provider keeps no part for.
				...(change.recurrenceId === "" ? [] : [readInFull(open)]),
			];
			if (await commitAsRead(client, open, writes)) return true;
			continue;
		}

		const { attempt } = step;
		if (pass === MAX_PASSES) {
			// Without the attempt that was refused, or the next run can't tell if it landed.
			if (!attempt.sentAgain) {
				await commitAsRead(client, open, [putChange(change), ...dates]);
			}
			break;
		}
		const copy = copyOf(attempt);
		if (sent.has(copy)) {
			throw new Error("The provider doesn't show what it answered to a write");
		}
		const write = await writeOf(open, change, attempt, at, part);
		const writes = [putChange({ ...change, attempt }), ...dates];
		if (!(await commitAsRead(client, open, writes))) continue;
		sent.add(copy);
		const result = await signIn.calendar.write(token, write);
		answer = { attempt, result };
		hasLanded ||= result.kind === "Written" || result.kind === "Gone";
		if (result.kind === "Written") known = result.part;
	}
	throw new Error("The event kept changing while its change was sent");
};

const unsentReason = ({ calendar, signIn }: OpenChange): string => {
	if (!signIn) return "The sign-in for this calendar has ended.";
	return calendar.subscriptionEnabled
		? `${signIn.name} didn't answer.`
		: "This calendar is turned off.";
};

/**
 * Puts a change back that can't be sent: the queue gave up on its job, or the
 * calendar or its sign-in is off. Nothing sends it again after that. When it did
 * arrive, the next read shows it.
 *
 * It does nothing when the open change is a newer one, which has tries of its
 * own. Exported for a host whose dead-letter consumer settles a job that was cut
 * off in its last delivery.
 */
export const putChangeBack = async (
	client: CalendarChangeClient,
	address: ChangeAddress,
	log: Logger,
): Promise<void> => {
	for (let pass = 0; pass < MAX_PASSES; pass += 1) {
		const open = await findOpenChange(client, address);
		if (open?.change.changeId !== address.changeId) return;
		const writes = await putBackUnread(client, open, unsentReason(open), log);
		if (await commitAsRead(client, open, writes)) return;
	}
	throw new Error("The event kept changing while its change was put back");
};
