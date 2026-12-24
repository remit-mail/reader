import { randomUUID } from "node:crypto";
import {
	type CalendarFeedFetcher,
	refreshCalendarSubscription,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarRefreshEvent,
	FifoQueueProducer,
} from "@remit/data-ports";
import type { SyncCalendarEvent } from "@remit/data-ports/calendar-events";
import { CalendarSource } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import pMap from "p-map";
import type { RemitClient } from "./data-client.js";

export interface CalendarReadOptions {
	fetcher?: CalendarFeedFetcher | undefined;
	/** How many feeds are read side by side, 4 unless the host says otherwise. */
	readsAtOnce?: number | undefined;
	/** The largest feed that is stored, 10 MB unless the host says otherwise. */
	maxFeedBytes?: number | undefined;
}

/** This person's calendars that something reads: a feed or a provider. */
const readableOf = async (
	client: Pick<RemitClient, "calendarCollection">,
	accountConfigId: string,
): Promise<Record<"subscribed" | "connected", CalendarCollectionItem[]>> => {
	const enabled = (
		await client.calendarCollection.listByAccountConfig(accountConfigId)
	).filter(({ subscriptionEnabled }) => subscriptionEnabled);
	const from = (origin: CalendarCollectionItem["source"]) =>
		enabled.filter(({ source }) => source === origin);
	return {
		subscribed: from(CalendarSource.Subscribed),
		connected: from(CalendarSource.Connected),
	};
};

/**
 * Queues a read of one connected calendar, or of an account's list of calendars
 * and then of each that is on. The calendar was read for this request once its
 * `subscriptionCheckedAt` is at or past `requestedAt`.
 *
 * Its group is not the one of the account's mail, so a provider that is slow
 * doesn't hold that up.
 */
export const requestCalendarSync = (
	queue: FifoQueueProducer<SyncCalendarEvent>,
	{
		requestedAt,
		...calendar
	}: Pick<SyncCalendarEvent, "accountId" | "accountConfigId" | "calendarId"> & {
		requestedAt: number;
	},
): Promise<void> => {
	const eventId = randomUUID();
	return queue.send({
		body: {
			type: "SYNC_CALENDAR",
			eventId,
			timestamp: requestedAt,
			...calendar,
		},
		groupId: calendar.calendarId ?? `calendars:${calendar.accountId}`,
		deduplicationId: eventId,
	});
};

/** Queues a read of this person's subscribed and connected calendars that are on. */
export const requestCalendarRefresh = async (
	client: RemitClient<"accountFanout" | "sync">,
	accountConfigId: string,
	requestedAt: number,
): Promise<void> => {
	const { subscribed, connected } = await readableOf(client, accountConfigId);
	if (subscribed.length > 0) {
		await client.queues.accountFanout.send({
			body: { type: "CalendarRefresh", accountConfigId, requestedAt },
		});
	}
	for (const accountId of new Set(connected.map((one) => one.accountId))) {
		await requestCalendarSync(client.queues.sync, {
			accountId,
			accountConfigId,
			requestedAt,
		});
	}
};

/**
 * Reads every subscribed calendar of one person that wasn't read since the
 * event was queued, side by side. A redelivery so reads only what the delivery
 * before it could not store.
 *
 * A feed that can't be read is no fault: its reason is on the calendar. A
 * calendar that can't be stored is one, and is thrown once the others are done.
 *
 * The log and the errors name the calendar and never the address, which for a
 * Google secret address is the whole credential, nor anything a feed says,
 * because a feed can repeat its address.
 */
export const runCalendarRefresh = async (
	client: Pick<RemitClient, "calendarCollection" | "calendarStore">,
	{ accountConfigId, requestedAt }: CalendarRefreshEvent,
	log: Logger,
	{ fetcher = fetch, readsAtOnce = 4, maxFeedBytes }: CalendarReadOptions = {},
): Promise<void> => {
	const { subscribed } = await readableOf(client, accountConfigId);
	const waiting = subscribed.filter(
		(collection) => collection.subscriptionCheckedAt < requestedAt,
	);
	// The caller waits for a read at or past `requestedAt`, which came from
	// another clock that may run ahead of this one.
	const now = Math.max(Date.now(), requestedAt);
	const faults: Error[] = [];
	const read = async (calendar: CalendarCollectionItem): Promise<void> => {
		const refresh = await refreshCalendarSubscription(
			client.calendarStore,
			calendar,
			now,
			fetcher,
			maxFeedBytes,
		);
		if (!refresh.ok) {
			log.warn(
				{ calendarId: calendar.calendarId, reason: refresh.reason },
				"Subscribed calendar could not be read",
			);
		}
	};
	await pMap(
		waiting,
		(calendar) =>
			read(calendar).catch((error: unknown) => {
				faults.push(
					new Error(`Calendar ${calendar.calendarId} could not be stored`, {
						cause: error,
					}),
				);
			}),
		{ concurrency: readsAtOnce },
	);
	if (faults.length > 0) {
		throw new AggregateError(
			faults,
			`${faults.length} of ${waiting.length} subscribed calendars could not be stored`,
		);
	}
};
