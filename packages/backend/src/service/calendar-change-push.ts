import { randomUUID } from "node:crypto";
import type { CalendarChangeItem } from "@remit/data-ports";
import type { CalendarQueue } from "./queues.js";

export type PushCalendarChange = (
	change: Pick<
		CalendarChangeItem,
		"accountId" | "accountConfigId" | "calendarObjectId" | "changeId"
	>,
) => Promise<void>;

/** Queues the job that sends a stored change to the provider. */
export const pushCalendarChange =
	(queue: CalendarQueue): PushCalendarChange =>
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
