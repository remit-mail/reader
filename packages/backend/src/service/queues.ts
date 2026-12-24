import type {
	AccountFanoutEvent,
	FifoQueueProducer,
	QueueProducer,
} from "@remit/data-ports";
import type {
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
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
	| SyncCalendarEvent
	| FlagPushEvent
	| MailboxManagementEvent
	| MessageMoveQueueEvent;

export interface RemitClientQueues {
	sync: FifoQueueProducer<SyncQueueEvent>;
	accountFanout: QueueProducer<AccountFanoutEvent>;
	smtp: QueueProducer<SendMessageEvent>;
	messageManagement: QueueProducer<
		PlacementMovePushEvent | PushCalendarChangeEvent
	>;
	body: QueueProducer<SyncMessageBodyEvent>;
}

export type QueueName = keyof RemitClientQueues;
