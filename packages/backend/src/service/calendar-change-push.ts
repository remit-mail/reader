import { randomUUID } from "node:crypto";
import type { CalendarChangeItem, QueueProducer } from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
import type { Logger } from "@remit/logger";

export type PushCalendarChange = (
	change: Pick<
		CalendarChangeItem,
		"accountId" | "accountConfigId" | "calendarObjectId" | "changeId"
	>,
) => Promise<void>;

/**
 * Queues the job that sends a stored change to the provider.
 *
 * The change is saved by then, and the next read of its calendar queues every
 * pending one again. So a queue that is down doesn't fail the request: the
 * person would make the same change a second time. It raises an alert instead.
 */
export const pushCalendarChange =
	(
		queue: QueueProducer<PushCalendarChangeEvent>,
		log: Logger,
	): PushCalendarChange =>
	async ({ accountId, accountConfigId, calendarObjectId, changeId }) => {
		const event: PushCalendarChangeEvent = {
			type: "PUSH_CALENDAR_CHANGE",
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			accountConfigId,
			calendarObjectId,
			changeId,
		};
		await queue.send({ body: event }).catch((error: unknown) => {
			log.error(
				{
					alert: "calendar_change_push_enqueue_failed",
					eventId: event.eventId,
					accountId,
					accountConfigId,
					calendarObjectId,
					changeId,
					errorName: (error as { name?: string })?.name,
				},
				"Failed to enqueue PUSH_CALENDAR_CHANGE (the change is stored, and the next read of its calendar queues it again)",
			);
		});
	};
