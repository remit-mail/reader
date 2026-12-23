import {
	type CalendarFeedFetcher,
	refreshCalendarSubscription,
} from "@remit/calendar-service";
import type {
	CalendarCollectionItem,
	CalendarRefreshEvent,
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
 * Reads every subscribed calendar of one person that wasn't read since the
 * event was queued.
 *
 * A feed that can't be read is an outcome and not a fault: its reason is on the
 * calendar, and the next look reads it again. Anything else fails the event
 * after the other calendars are done, and its redelivery skips those.
 *
 * The log names the calendar and never the address, which for a Google secret
 * address is the whole credential.
 */
export const runCalendarRefresh = async (
	client: Pick<RemitClient, "calendarCollection" | "calendarStore">,
	{ accountConfigId, requestedAt }: CalendarRefreshEvent,
	log: Logger,
	fetcher: CalendarFeedFetcher = fetch,
): Promise<void> => {
	const waiting = (await subscriptionsOf(client, accountConfigId)).filter(
		(collection) => collection.subscriptionCheckedAt < requestedAt,
	);

	const read = async (collection: CalendarCollectionItem): Promise<boolean> => {
		const { calendarId } = collection;
		return refreshCalendarSubscription(
			client.calendarStore,
			collection,
			Date.now(),
			fetcher,
		).then(
			(refresh) => {
				if (!refresh.ok) {
					log.warn(
						{ calendarId, reason: refresh.reason },
						"Subscribed calendar could not be read",
					);
				}
				return true;
			},
			(error: unknown) => {
				log.error({ calendarId, error }, "Subscribed calendar refresh failed");
				return false;
			},
		);
	};
	const outcomes = await pMap(waiting, read, { concurrency: READS_AT_ONCE });

	const failed = outcomes.filter((ok) => !ok).length;
	if (failed > 0) {
		throw new Error(
			`Calendar refresh failed for ${failed} of ${waiting.length} calendars`,
		);
	}
};
