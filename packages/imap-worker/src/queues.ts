import type { FifoQueueProducer, QueueProducer } from "@remit/data-ports";
import type {
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
import type { ImapEvent, WorkerEvent } from "./events.js";

export interface WorkerQueues {
	mailboxes: FifoQueueProducer<ImapEvent | SyncCalendarEvent>;
	messages: FifoQueueProducer<ImapEvent>;
	flags: FifoQueueProducer<ImapEvent>;
	body: QueueProducer<ImapEvent>;
	mailboxManagement: QueueProducer<ImapEvent>;
	messageManagement: QueueProducer<WorkerEvent | PushCalendarChangeEvent>;
}
