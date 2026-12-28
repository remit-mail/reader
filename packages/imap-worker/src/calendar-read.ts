import {
	atProvider,
	CALENDAR_COMMIT_SIZE,
	calendarWriteSize,
	keepEventDates,
	mergeEventParts,
	putAtProvider,
	type StoredEvent,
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
import { CalendarOvertakenError } from "@remit/data-ports/errors";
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
/** How many stored events are held at once, with their text. */
const STORED_AT_ONCE = 200;
const ERROR_MAX_LENGTH = 512;

export interface CalendarRead {
	store: ICalendarStore;
	/** What the provider has, or what changed there since a cursor. */
	changesSince: (cursor: string) => AsyncIterable<RemoteChange>;
	log: Logger;
	/** When this read was asked for or started, whichever is later. */
	now: number;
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

/**
 * Brings what changed at the provider into a connected calendar, or everything
 * it has when there is no cursor. It writes only to remit.
 *
 * Whatever stops it, the next read brings the same changes again: the new cursor
 * lands with the last commit. It rejects when meanwhile another read stored
 * something, the cursor was emptied, or the calendar was turned off or removed.
 * No other read stops the one that stored last, so several at once never all
 * stop each other. A read that fails at the provider says so on the calendar.
 *
 * News about an event with a pending change goes into that change, and the event
 * stays as the person left it. What was read can be older than what a job stored
 * meanwhile. That job asks for a read of its own, which puts it right.
 *
 * Answers `NeedsFullRead` when only a read of the whole calendar gets it right.
 * The cursor is empty by then.
 */
export const readConnectedCalendar = async (
	{ store, changesSince, log, now }: CalendarRead,
	started: CalendarCollectionItem,
): Promise<"Done" | "NeedsFullRead"> => {
	const { accountConfigId, accountId, calendarId, timezone } = started;
	const { calendarCollection, calendarObject, calendarChange } = store.repos;
	const isFull = started.syncCursor === "";
	const checkedAt = Math.max(now, started.subscriptionCheckedAt);

	/** By event, the dates that the provider listed. Null when some may be missing. */
	const seen = new Map<string, Set<string> | null>();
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

	const listOpenChanges = async (): Promise<Map<string, CalendarChangeItem>> =>
		new Map(
			(await calendarChange.list(accountConfigId, accountId))
				.filter((change) => change.calendarId === calendarId)
				.map((change) => [change.calendarObjectId, change]),
		);

	/** Stores what the provider has of an event, null for nothing. False when it can't be stored. */
	const put = async (
		resourceName: string,
		stored: StoredEvent,
		icalData: string | null,
	): Promise<boolean> => {
		const isPending = stored.change?.state === CalendarChangeState.Pending;
		// The same text can still give other times, in another zone.
		if (icalData === atProvider(stored) && (isPending || icalData === null)) {
			return true;
		}
		const write = await putAtProvider(calendar, resourceName, stored, icalData);
		if (!write.ok) {
			report(resourceName, write.error.code);
			return false;
		}
		if (
			write.value.kind === "PutObject" &&
			isStoredAs(stored.object, write.value)
		) {
			return true;
		}
		const calendarObjectId = deriveCalendarObjectId(calendarId, resourceName);
		await add([
			{ kind: "RequireEvent", accountConfigId, calendarObjectId, ...stored },
			write.value,
		]);
		return true;
	};

	const applyToEvent = async (
		eventId: string,
		parts: readonly (RemotePart | UnreadablePart)[],
		stored: StoredEvent,
	): Promise<void> => {
		const dates = seen.get(eventId) ?? new Set<string>();
		if (seen.get(eventId) !== null) seen.set(eventId, dates);
		const readable: RemotePart[] = [];
		for (const part of parts) {
			if (part.state === "Unreadable") {
				report(eventId, part.reason);
				seen.set(eventId, null);
				continue;
			}
			readable.push(part);
			dates.add(part.at.recurrenceId);
		}
		if (readable.length === 0) return;
		const merged = await mergeEventParts(
			atProvider(stored),
			readable,
			timezone,
		);
		if (!merged.ok) report(eventId, merged.error.code);
		else needsFullRead ||= merged.value.needsFullRead && !isFull;
		if (!merged.ok || !(await put(eventId, stored, merged.value.icalData))) {
			seen.set(eventId, null);
		}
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
		if (writes.length > 0) {
			await commit();
		} else {
			// Once another read stored something, no commit of this one can land.
			const { subscriptionFetchedAt } = await calendarCollection.get(
				accountConfigId,
				calendarId,
			);
			if (subscriptionFetchedAt !== calendar.subscriptionFetchedAt) {
				throw new CalendarOvertakenError();
			}
		}
		const changes = await listOpenChanges();
		const events = await pMap(
			byEvent,
			async ([eventId, ofEvent]) => {
				const id = deriveCalendarObjectId(calendarId, eventId);
				const object = await calendarObject.find(calendarId, id);
				const stored = { object, change: changes.get(id) ?? null };
				return { eventId, ofEvent, stored };
			},
			{ concurrency: LOOKUPS_AT_ONCE },
		);
		for (const { eventId, ofEvent, stored } of events) {
			await applyToEvent(eventId, ofEvent, stored);
		}
	};

	/** The stored calendar in pages. An event that is deleted meanwhile moves no other. */
	async function* storedEvents(): AsyncGenerator<CalendarObjectItem[]> {
		let after = "";
		for (;;) {
			const page = await calendarObject.listInIdOrder(calendarId, {
				after,
				limit: STORED_AT_ONCE,
			});
			yield page;
			const last = page.at(-1);
			if (!last || page.length < STORED_AT_ONCE) return;
			after = last.calendarObjectId;
		}
	}

	/** Only after a full read: takes out of remit what the provider didn't list. */
	const takeOutUnlisted = async (): Promise<void> => {
		if (writes.length > 0) await commit();
		const takeOut = async (resourceName: string, stored: StoredEvent) => {
			const base = atProvider(stored);
			if (base === null) return;
			const dates = seen.get(resourceName);
			if (dates === undefined) await put(resourceName, stored, null);
			if (!dates) return;
			const kept = await keepEventDates(base, dates, timezone);
			if (kept.ok) await put(resourceName, stored, kept.value);
			else report(resourceName, kept.error.code);
		};
		for await (const page of storedEvents()) {
			const changes = await listOpenChanges();
			for (const object of page) {
				const change = changes.get(object.calendarObjectId) ?? null;
				await takeOut(object.resourceName, { object, change });
			}
		}
		// The event of a delete that is on its way isn't in remit any more.
		for (const change of (await listOpenChanges()).values()) {
			const { state, kind, resourceName } = change;
			if (state !== CalendarChangeState.Pending) continue;
			if (kind !== CalendarChangeKind.Delete) continue;
			if (change.recurrenceId !== "") continue;
			await takeOut(resourceName, { object: null, change });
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
		const { size: failed } = unreadable;
		await commit({
			syncCursor: change.cursor,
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
