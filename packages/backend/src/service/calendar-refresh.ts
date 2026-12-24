import {
	type CalendarFeedFetcher,
	fetchCalendarFeed,
	storeCalendarFeed,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarRefreshEvent,
} from "@remit/data-ports";
import { CalendarSource } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import { inTurn } from "@remit/mailbox-service/in-turn";
import pMap from "p-map";
import type { RemitClient } from "./data-client.js";

export interface CalendarReadOptions {
	fetcher?: CalendarFeedFetcher | undefined;
	/** How many feeds are downloaded side by side, all of them unless the host says otherwise. */
	readsAtOnce?: number | undefined;
	/** The largest feed that is stored, 10 MB unless the host says otherwise. */
	maxFeedBytes?: number | undefined;
}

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
 * Reads every subscribed calendar of one person that wasn't read since the
 * event was queued. A redelivery so reads only what the delivery before it could
 * not store. The downloads run side by side, so a feed that hangs holds up no
 * other. Each feed is then stored in turn.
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
	{
		fetcher = fetch,
		readsAtOnce = Infinity,
		maxFeedBytes,
	}: CalendarReadOptions = {},
): Promise<void> => {
	const waiting = (await subscriptionsOf(client, accountConfigId)).filter(
		(collection) => collection.subscriptionCheckedAt < requestedAt,
	);
	// The caller waits for a read at or past `requestedAt`, which came from
	// another clock that may run ahead of this one.
	const now = Math.max(Date.now(), requestedAt);
	const faults: Error[] = [];
	const turns = new Map<string, Promise<unknown>>();
	const read = async (calendar: CalendarCollectionItem): Promise<void> => {
		const fetched = await fetchCalendarFeed(
			calendar.subscriptionUrl,
			fetcher,
			maxFeedBytes,
		);
		const refresh = await inTurn(turns, "store", () =>
			storeCalendarFeed(
				client.calendarStore,
				calendar,
				fetched,
				now,
				maxFeedBytes,
			),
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
