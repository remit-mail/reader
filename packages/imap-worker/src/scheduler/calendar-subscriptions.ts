import {
	type CalendarReadOptions,
	readSubscribedCalendars,
} from "@remit/backend/calendar-refresh";
import type { RemitClient } from "@remit/backend/client";
import { isSubscriptionDue } from "@remit/calendar-service";
import type {
	ICalendarCollectionRepository,
	ICalendarStore,
} from "@remit/data-ports";
import type { Logger } from "@remit/logger";
import type { CalendarSubscriptionTally } from "./run-tick.js";

export interface CalendarSubscriptionRefreshDeps extends CalendarReadOptions {
	calendarCollection: Pick<
		ICalendarCollectionRepository,
		"listEnabledSubscriptions"
	>;
	calendarStore: ICalendarStore;
	log: Logger;
}

/**
 * Re-reads every enabled subscription whose last fetch is at least
 * `intervalMs` old. A disabled subscription is never listed, which is what
 * stops its refresh while leaving its events in place.
 */
export const refreshDueCalendarSubscriptions = async (
	deps: CalendarSubscriptionRefreshDeps,
	now: number,
	intervalMs: number,
): Promise<CalendarSubscriptionTally> => {
	const enabled = await deps.calendarCollection.listEnabledSubscriptions();
	const due = enabled.filter((collection) =>
		isSubscriptionDue(collection, now, intervalMs),
	);

	const reads = await readSubscribedCalendars(
		deps.calendarStore,
		due,
		now,
		deps.log,
		deps,
	);
	return { ...reads, notDue: enabled.length - due.length };
};

export const buildCalendarSubscriptionRefresh =
	(
		client: Pick<RemitClient, "calendarCollection" | "calendarStore">,
		log: Logger,
		options?: CalendarReadOptions,
	): ((
		now: number,
		intervalMs: number,
	) => Promise<CalendarSubscriptionTally>) =>
	(now, intervalMs) =>
		refreshDueCalendarSubscriptions(
			{
				...options,
				calendarCollection: client.calendarCollection,
				calendarStore: client.calendarStore,
				log,
			},
			now,
			intervalMs,
		);
