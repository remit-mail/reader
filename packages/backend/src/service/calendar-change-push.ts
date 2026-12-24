import { randomUUID } from "node:crypto";
import type { CalendarChangeItem, QueueProducer } from "@remit/data-ports";
import type { CalendarJobEvent } from "@remit/data-ports/calendar-events";

export type PushCalendarChange = (
	change: Pick<
		CalendarChangeItem,
		"accountId" | "accountConfigId" | "calendarObjectId" | "changeId"
	>,
) => Promise<void>;

/** Queues the job that sends a stored change to the provider. */
export const pushCalendarChange =
	(queue: QueueProducer<CalendarJobEvent>): PushCalendarChange =>
	({ accountId, accountConfigId, calendarObjectId, changeId }) =>
		queue.send({
			body: {
				type: "PUSH_CALENDAR_CHANGE",
				eventId: randomUUID(),
				timestamp: Date.now(),
				accountId,
				accountConfigId,
				calendarObjectId,
				changeId,
			},
		});
