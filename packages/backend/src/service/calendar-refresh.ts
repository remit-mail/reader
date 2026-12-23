import {
	type CalendarFeedFetcher,
	refreshCalendarSubscription,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarRefreshEvent,
	ICalendarStore,
} from "@remit/data-ports";
import { CalendarSource } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import pMap from "p-map";
import type { RemitClient } from "./data-client.js";

// A feed can be 10 MB and takes several times that while it is parsed.
const READS_AT_ONCE = 4;

const subscriptionsOf = async (
	client: Pick<RemitClient, "calendarCollection">,
	accountConfigId: string,
): Promise<CalendarCollectionItem[]> => {
	const collections =
		await client.calendarCollection.listByAccountConfig(accountConfigId);
	return collections.filter(
		({ source, subscriptionEnabled }) =>
			source === CalendarSource.Subscribed && subscriptionEnabled,
	);
};

/** Queues a read of this person's subscribed calendars, or nothing when they have none. */
export const requestCalendarRefresh = async (
	client: RemitClient<"accountFanout">,
	accountConfigId: string,
	requestedAt: number,
): Promise<void> => {
	const subscriptions = await subscriptionsOf(client, accountConfigId);
	if (subscriptions.length === 0) return;
	await client.queues.accountFanout.send({
		body: { type: "CalendarRefresh", accountConfigId, requestedAt },
	});
};

/**
 * The database's own error, without the query drizzle wraps it in: that one can
 * carry the parameters of the write, which are the events of the feed.
 */
const rootCauseOf = (error: unknown): unknown =>
	error instanceof Error && error.cause !== undefined
		? rootCauseOf(error.cause)
		: error;

export interface SubscribedCalendarReads {
	refreshed: number;
	failed: number;
}

/**
 * Reads these subscribed calendars again, side by side.
 *
 * A feed that can't be read counts as failed and is no fault: its reason is on
 * the calendar. A calendar that can't be stored is one, and is thrown once the
 * others are done.
 *
 * The log and the errors name the calendar and never the address, which for a
 * Google secret address is the whole credential, nor anything a feed says,
 * because a feed can repeat its address.
 */
export const readSubscribedCalendars = async (
	calendarStore: ICalendarStore,
	calendars: readonly CalendarCollectionItem[],
	now: number,
	log: Logger,
	fetcher: CalendarFeedFetcher = fetch,
): Promise<SubscribedCalendarReads> => {
	const faults: Error[] = [];
	const read = async (calendar: CalendarCollectionItem): Promise<boolean> => {
		const refresh = await refreshCalendarSubscription(
			calendarStore,
			calendar,
			now,
			fetcher,
		);
		if (!refresh.ok) {
			log.warn(
				{ calendarId: calendar.calendarId, reason: refresh.reason },
				"Subscribed calendar could not be read",
			);
		}
		return refresh.ok;
	};
	const outcomes = await pMap(
		calendars,
		(calendar) =>
			read(calendar).catch((error: unknown) => {
				faults.push(
					new Error(`Calendar ${calendar.calendarId} could not be stored`, {
						cause: rootCauseOf(error),
					}),
				);
				return false;
			}),
		{ concurrency: READS_AT_ONCE },
	);
	if (faults.length > 0) {
		throw new AggregateError(
			faults,
			`${faults.length} of ${calendars.length} subscribed calendars could not be stored`,
		);
	}
	const refreshed = outcomes.filter(Boolean).length;
	return { refreshed, failed: outcomes.length - refreshed };
};

/**
 * Reads every subscribed calendar of one person that wasn't read since the
 * event was queued. A redelivery so reads only what the delivery before it
 * could not store.
 */
export const runCalendarRefresh = async (
	client: Pick<RemitClient, "calendarCollection" | "calendarStore">,
	{ accountConfigId, requestedAt }: CalendarRefreshEvent,
	log: Logger,
	fetcher?: CalendarFeedFetcher,
): Promise<void> => {
	const waiting = (await subscriptionsOf(client, accountConfigId)).filter(
		(collection) => collection.subscriptionCheckedAt < requestedAt,
	);
	// The caller waits for a read at or past `requestedAt`, which came from
	// another clock that may run ahead of this one.
	const now = Math.max(Date.now(), requestedAt);
	await readSubscribedCalendars(
		client.calendarStore,
		waiting,
		now,
		log,
		fetcher,
	);
};
