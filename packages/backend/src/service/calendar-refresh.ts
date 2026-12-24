import {
	askCalendarFeed,
	type CalendarFeedFetcher,
	type CalendarSubscriptionRefresh,
	downloadCalendarFeed,
	refreshCalendarSubscription,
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
	/** How many feeds are downloaded before their turn to be stored, 4 unless the host says otherwise. */
	readsAtOnce?: number | undefined;
	/** The largest feed that is stored, 10 MB unless the host says otherwise. */
	maxFeedBytes?: number | undefined;
}

/**
 * How many feeds are asked side by side. A host may allow six connections that
 * wait for an answer, and storing a calendar takes one of them.
 */
const ASKED_AT_ONCE = 5;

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
 * not store. The feeds are asked side by side, so one that hangs holds up no
 * other, and stored in turn. A feed that answers while `readsAtOnce` others are
 * waiting for their turn is asked again in its own.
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
	const waiting = (await subscriptionsOf(client, accountConfigId)).filter(
		(collection) => collection.subscriptionCheckedAt < requestedAt,
	);
	// The caller waits for a read at or past `requestedAt`, which came from
	// another clock that may run ahead of this one.
	const now = Math.max(Date.now(), requestedAt);
	const faults: Error[] = [];
	const turns = new Map<string, Promise<unknown>>();
	let downloads = 0;
	const refreshOf = async (
		calendar: CalendarCollectionItem,
	): Promise<CalendarSubscriptionRefresh> => {
		const answer = await askCalendarFeed(calendar.subscriptionUrl, fetcher);
		if (answer.ok && downloads >= readsAtOnce) {
			await answer.value.body?.cancel();
			return inTurn(turns, "store", () =>
				refreshCalendarSubscription(
					client.calendarStore,
					calendar,
					now,
					fetcher,
					maxFeedBytes,
				),
			);
		}
		downloads += 1;
		const fetched = await downloadCalendarFeed(answer, maxFeedBytes);
		return inTurn(turns, "store", () =>
			storeCalendarFeed(
				client.calendarStore,
				calendar,
				fetched,
				now,
				maxFeedBytes,
			),
		).finally(() => {
			downloads -= 1;
		});
	};
	const read = async (calendar: CalendarCollectionItem): Promise<void> => {
		const refresh = await refreshOf(calendar);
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
		{ concurrency: ASKED_AT_ONCE },
	);
	if (faults.length > 0) {
		throw new AggregateError(
			faults,
			`${faults.length} of ${waiting.length} subscribed calendars could not be stored`,
		);
	}
};
