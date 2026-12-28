import type {
	AccountFanoutEvent,
	FifoQueueProducer,
	QueueProducer,
} from "@remit/data-ports";
import type { CalendarJobEvent } from "@remit/data-ports/calendar-events";
import type {
	EraseMailEvent,
	MoveMailEvent,
	OrganizeNextEvent,
} from "@remit/data-ports/mutation-events";
import type {
	FlagPushEvent,
	MailboxManagementEvent,
	SendMessageEvent,
	SyncMessageBodyEvent,
} from "@remit/mailbox-service";
import type { SyncMailboxesEvent } from "./trigger-sync.js";

export type SyncQueueEvent =
	| SyncMailboxesEvent
	| FlagPushEvent
	| MailboxManagementEvent
	| MoveMailEvent
	| EraseMailEvent
	| OrganizeNextEvent;

export type CalendarQueue = Pick<QueueProducer<CalendarJobEvent>, "send">;

export interface RemitClientQueues {
	sync: FifoQueueProducer<SyncQueueEvent>;
	accountFanout: QueueProducer<AccountFanoutEvent>;
	smtp: QueueProducer<SendMessageEvent>;
	/** Every calendar job. The host picks where each one goes. */
	calendar: CalendarQueue;
	body: QueueProducer<SyncMessageBodyEvent>;
}

export type QueueName = keyof RemitClientQueues;
