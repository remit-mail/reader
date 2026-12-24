import type {
	AccountFanoutEvent,
	FifoQueueProducer,
	QueueProducer,
} from "@remit/data-ports";
import type { CalendarJobEvent } from "@remit/data-ports/calendar-events";
import type {
	FlagPushEvent,
	MailboxManagementEvent,
	MessageMoveQueueEvent,
	PlacementMovePushEvent,
	SendMessageEvent,
	SyncMessageBodyEvent,
} from "@remit/mailbox-service";
import type { SyncMailboxesEvent } from "./trigger-sync.js";

export type SyncQueueEvent =
	| SyncMailboxesEvent
	| FlagPushEvent
	| MailboxManagementEvent
	| MessageMoveQueueEvent;

export interface RemitClientQueues {
	sync: FifoQueueProducer<SyncQueueEvent>;
	accountFanout: QueueProducer<AccountFanoutEvent>;
	smtp: QueueProducer<SendMessageEvent>;
	messageManagement: QueueProducer<PlacementMovePushEvent>;
	/** Every calendar job. The host picks where each one goes. */
	calendar: QueueProducer<CalendarJobEvent>;
	body: QueueProducer<SyncMessageBodyEvent>;
}

export type QueueName = keyof RemitClientQueues;
