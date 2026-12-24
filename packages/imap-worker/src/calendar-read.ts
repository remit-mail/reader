import {
	CALENDAR_COMMIT_SIZE,
	calendarWriteSize,
	deleteCalendarObjectWrite,
	type EventPart,
	keepEventDates,
	mergeEventParts,
	prepareCalendarObject,
} from "@remit/calendar-service";
import type {
	CalendarChangeItem,
	CalendarCollectionItem,
	CalendarObjectItem,
	CalendarWrite,
	ICalendarStore,
	PutCalendarObjectWrite,
	UpdateCalendarCollectionInput,
} from "@remit/data-ports";
import { deriveCalendarObjectId } from "@remit/data-ports/id";
import { CalendarChangeKind, CalendarChangeState } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import type {
	RemoteChange,
	RemotePart,
	UnreadablePart,
} from "@remit/mail-oauth-service";
import pMap from "p-map";

/** How many parts are looked at together. */
const PARTS_AT_ONCE = 100;
const LOOKUPS_AT_ONCE = 10;
const ERROR_MAX_LENGTH = 512;

export interface CalendarRead {
	store: ICalendarStore;
	/** What the provider has, or what changed there since a cursor. */
	changesSince: (cursor: string) => AsyncIterable<RemoteChange>;
	log: Logger;
	/** When this read was asked for or started, whichever is later. */
	now: number;
}

/** What this read did with an event so far. */
interface SeenEvent {
	/** Of the event as this read left it. Null when it isn't stored. */
	etag: string | null;
	/** The dates of the series that the provider listed. Null when some may be missing. */
	dates: Set<string> | null;
	isLeftAlone: boolean;
}

const isStoredAs = (
	stored: CalendarObjectItem | null,
	{ object }: PutCalendarObjectWrite,
): boolean =>
	stored !== null &&
	(Object.keys(object) as (keyof typeof object)[]).every(
		// How far a series is written out depends on the day of the read.
		(name) => name === "expandedThrough" || stored[name] === object[name],
	);

const putChange = (
	{
		accountId: _,
		createdAt: __,
		updatedAt: ___,
		...change
	}: CalendarChangeItem,
	baseIcalData: string,
): CalendarWrite => ({
	kind: "PutChange",
	change: { ...change, baseIcalData },
});

/** A whole event that the provider doesn't have. */
const cancelledPart = (eventId: string): RemotePart => ({
	at: { calendarId: "", eventId, recurrenceId: "" },
	state: "Cancelled",
	icalData: "",
	version: "",
	writtenBy: "",
	original: null,
});

/**
 * The parts of an event with a change that waits for the person. The calendar
 * shows the provider's version of such an event, and the person's own when the
 * provider has none any more. Without a `baseIcalData` the provider has none.
 */
const besideWaiting = (
	change: CalendarChangeItem,
	parts: readonly RemotePart[],
): { parts: readonly EventPart[]; writes: CalendarWrite[] } => {
	const { recurrenceId, icalData, baseIcalData } = change;
	const isIts = ({ at }: RemotePart) => at.recurrenceId === recurrenceId;
	const last = parts
		.filter((part) => isIts(part) || part.at.recurrenceId === "")
		.at(-1);
	if (last?.state === "Cancelled") {
		if (change.kind === CalendarChangeKind.Delete) {
			const { accountConfigId, calendarObjectId } = change;
			return {
				parts,
				writes: [{ kind: "DeleteChange", accountConfigId, calendarObjectId }],
			};
		}
		const theirs = { at: { ...last.at, recurrenceId }, icalData };
		return {
			parts: [
				...parts.filter((part) => part !== last),
				{ ...theirs, state: "Present" },
			],
			writes: baseIcalData === "" ? [] : [putChange(change, "")],
		};
	}
	const isBack = last && isIts(last) && baseIcalData === "";
	return { parts, writes: isBack ? [putChange(change, last.icalData)] : [] };
};

/**
 * Brings what changed at the provider into a connected calendar, or everything
 * it has when there is no cursor. It writes only to remit.
 *
 * Whatever stops it, the next read brings the same changes again: the new cursor
 * lands with the last commit. It rejects with `CalendarOvertakenError` when
 * another read stored something meanwhile, or the calendar was turned off or
 * removed. A read that fails at the provider says so on the calendar.
 *
 * An event with a pending change stays as the person left it, and so does one
 * that changed in remit since this read began: what was read can be older. The
 * old cursor then stays too, so the next read brings the event again.
 *
 * Answers `NeedsFullRead` when only a read of the whole calendar gets it right.
 * The cursor is empty by then.
 */
export const readConnectedCalendar = async (
	{ store, changesSince, log, now }: CalendarRead,
	started: CalendarCollectionItem,
): Promise<"Done" | "NeedsFullRead"> => {
	const { accountConfigId, accountId, calendarId, timezone } = started;
	const { calendarObject, calendarChange } = store.repos;
	const isFull = started.syncCursor === "";
	const checkedAt = Math.max(now, started.subscriptionCheckedAt);

	const seen = new Map<string, SeenEvent>();
	const hadChange = new Set<string>();
	const unreadable = new Set<string>();
	let needsFullRead = false;
	let calendar = started;
	let writes: CalendarWrite[] = [];
	let size = 0;

	const commit = async (
		patch: UpdateCalendarCollectionInput = {},
	): Promise<void> => {
		const fetchedAt = Math.max(now, calendar.subscriptionFetchedAt + 1);
		const update = { ...patch, ...(needsFullRead && { syncCursor: "" }) };
		await store.commit([
			{ kind: "RequireConnectedCalendar", calendar, fetchedAt },
			...writes,
			...(Object.keys(update).length > 0
				? [
						{
							kind: "UpdateCollection",
							accountConfigId,
							calendarId,
							patch: update,
						} as const,
					]
				: []),
		]);
		calendar = { ...calendar, ...update, subscriptionFetchedAt: fetchedAt };
		writes = [];
		size = 0;
	};

	/** The writes of one event land together. */
	const add = async (event: CalendarWrite[]): Promise<void> => {
		const added = event.reduce((sum, one) => sum + calendarWriteSize(one), 0);
		if (writes.length > 0 && size + added > CALENDAR_COMMIT_SIZE) {
			await commit();
		}
		writes.push(...event);
		size += added;
	};

	/** The reason never quotes the event: the log holds nothing a person wrote. */
	const report = (eventId: string, reason: string): void => {
		unreadable.add(eventId);
		log.warn(
			{ calendarId, eventId, reason },
			"An event of a connected calendar could not be read",
		);
	};

	const listOpenChanges = async (): Promise<
		Map<string, CalendarChangeItem>
	> => {
		const changes = new Map<string, CalendarChangeItem>();
		for (const change of await calendarChange.list(
			accountConfigId,
			accountId,
		)) {
			if (change.calendarId !== calendarId) continue;
			changes.set(change.calendarObjectId, change);
			hadChange.add(change.calendarObjectId);
		}
		return changes;
	};

	/**
	 * Stores an event as it has to become, null for not at all, and gives its new
	 * etag. An event that can't be stored stays as it was.
	 */
	const put = async (
		resourceName: string,
		stored: CalendarObjectItem | null,
		change: CalendarChangeItem | null,
		icalData: string | null,
		changeWrites: CalendarWrite[] = [],
	): Promise<{ ok: true; etag: string | null } | { ok: false }> => {
		const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
		const eventWrites: CalendarWrite[] = [];
		let etag: string | null = null;
		if (icalData !== null) {
			const prepared = await prepareCalendarObject(calendar, {
				accountConfigId,
				calendarId,
				resourceName,
				icalData,
			});
			if (!prepared.ok) {
				report(resourceName, prepared.error.code);
				return { ok: false };
			}
			etag = prepared.value.object.etag;
			if (!isStoredAs(stored, prepared.value)) eventWrites.push(prepared.value);
		} else if (stored) {
			eventWrites.push(
				deleteCalendarObjectWrite({
					accountConfigId,
					calendarId,
					calendarObjectId,
				}),
			);
		}
		eventWrites.push(...changeWrites);
		if (eventWrites.length > 0) {
			await add([
				{
					kind: "RequireEvent",
					accountConfigId,
					calendarObjectId,
					object: stored,
					change,
				},
				...eventWrites,
			]);
		}
		return { ok: true, etag };
	};

	const applyToEvent = async (
		eventId: string,
		parts: readonly (RemotePart | UnreadablePart)[],
		stored: CalendarObjectItem | null,
		change: CalendarChangeItem | null,
	): Promise<void> => {
		const etag = stored?.etag ?? null;
		const before = seen.get(eventId);
		const event: SeenEvent = before ?? {
			etag,
			dates: new Set(),
			isLeftAlone: false,
		};
		seen.set(eventId, event);

		const readable: RemotePart[] = [];
		for (const part of parts) {
			if (part.state === "Unreadable") {
				report(eventId, part.reason);
				event.dates = null;
				continue;
			}
			readable.push(part);
			event.dates?.add(part.at.recurrenceId);
		}
		if (readable.length === 0) return;

		const changedSince = before
			? before.etag !== etag
			: stored
				? stored.syncSequence > started.syncSequence
				: !change && hadChange.has(deriveCalendarObjectId(calendarId, eventId));
		event.isLeftAlone ||=
			changedSince || change?.state === CalendarChangeState.Pending;
		if (event.isLeftAlone) return;

		const beside = change && besideWaiting(change, readable);
		const merged = await mergeEventParts(
			stored?.icalData ?? null,
			beside?.parts ?? readable,
			timezone,
		);
		if (!merged.ok) {
			report(eventId, merged.error.code);
			event.dates = null;
			return;
		}
		needsFullRead ||= merged.value.needsFullRead && !isFull;
		const written = await put(
			eventId,
			stored,
			change,
			merged.value.icalData,
			beside?.writes,
		);
		if (written.ok) event.etag = written.etag;
		else event.dates = null;
	};

	const applyParts = async (
		parts: readonly (RemotePart | UnreadablePart)[],
	): Promise<void> => {
		const byEvent = new Map<string, (RemotePart | UnreadablePart)[]>();
		for (const part of parts) {
			const { eventId } = part.at;
			const others = byEvent.get(eventId);
			if (others) others.push(part);
			else byEvent.set(eventId, [part]);
		}
		// Written first, so each event is looked up as this read left it.
		if (writes.length > 0) await commit();
		const changes = await listOpenChanges();
		const events = await pMap(
			byEvent,
			async ([eventId, ofEvent]) => {
				const id = deriveCalendarObjectId(calendarId, eventId);
				const stored = await calendarObject.find(calendarId, id);
				return { eventId, ofEvent, stored, change: changes.get(id) ?? null };
			},
			{ concurrency: LOOKUPS_AT_ONCE },
		);
		for (const { eventId, ofEvent, stored, change } of events) {
			await applyToEvent(eventId, ofEvent, stored, change);
		}
	};

	/** Only after a full read: takes out of remit what the provider didn't list. */
	const takeOutUnlisted = async (): Promise<void> => {
		if (writes.length > 0) await commit();
		const changes = await listOpenChanges();
		for (const object of await calendarObject.listByCalendar(calendarId)) {
			const { resourceName, calendarObjectId } = object;
			const change = changes.get(calendarObjectId) ?? null;
			changes.delete(calendarObjectId);
			if (change?.state === CalendarChangeState.Pending) continue;
			const event = seen.get(resourceName);
			if (!event) {
				if (object.syncSequence > started.syncSequence) continue;
				await applyToEvent(
					resourceName,
					[cancelledPart(resourceName)],
					object,
					change,
				);
				continue;
			}
			const { dates, etag, isLeftAlone } = event;
			if (!dates || isLeftAlone || etag !== object.etag) continue;
			const kept = await keepEventDates(object.icalData, dates, timezone);
			if (kept.ok) await put(resourceName, object, change, kept.value);
			else report(resourceName, kept.error.code);
		}
		// A delete that waits has no event in remit any more.
		const listed = new Set(
			[...seen.keys()].map((id) => deriveCalendarObjectId(calendarId, id)),
		);
		for (const [calendarObjectId, change] of changes) {
			if (change.state === CalendarChangeState.Pending) continue;
			if (change.kind !== CalendarChangeKind.Delete) continue;
			if (listed.has(calendarObjectId)) continue;
			await add([
				{
					kind: "RequireEvent",
					accountConfigId,
					calendarObjectId,
					object: null,
					change,
				},
				{ kind: "DeleteChange", accountConfigId, calendarObjectId },
			]);
		}
	};

	async function* changesOrFailure(): AsyncGenerator<RemoteChange> {
		try {
			yield* changesSince(started.syncCursor);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			await commit({
				subscriptionCheckedAt: checkedAt,
				subscriptionError: reason.slice(0, ERROR_MAX_LENGTH),
			});
			throw error;
		}
	}

	// Before the provider answers, so a change that lands meanwhile is known.
	await listOpenChanges();
	let parts: (RemotePart | UnreadablePart)[] = [];
	for await (const change of changesOrFailure()) {
		if (change.kind === "Part") {
			const isSameEvent = parts.at(-1)?.at.eventId === change.part.at.eventId;
			if (parts.length >= PARTS_AT_ONCE && !isSameEvent) {
				await applyParts(parts);
				parts = [];
				if (needsFullRead) break;
			}
			parts.push(change.part);
			continue;
		}
		if (change.kind === "CursorExpired") {
			if (isFull) throw new Error("The provider ended a read without a cursor");
			needsFullRead = true;
			break;
		}
		await applyParts(parts);
		if (needsFullRead) break;
		if (isFull) await takeOutUnlisted();
		const isAllStored = ![...seen.values()].some((one) => one.isLeftAlone);
		const { size: failed } = unreadable;
		await commit({
			...(isAllStored && { syncCursor: change.cursor }),
			subscriptionCheckedAt: checkedAt,
			subscriptionError:
				failed === 0
					? ""
					: `${failed} ${failed === 1 ? "event" : "events"} could not be read`,
		});
		return "Done";
	}
	if (!needsFullRead)
		throw new Error("The provider ended a read without a cursor");
	await commit();
	return "NeedsFullRead";
};
