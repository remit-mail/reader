import type {
	DelayingQueueProducer,
	FifoQueueProducer,
	QueueProducer,
} from "@remit/data-ports";
import type { ImapEvent, TriedBefore, WorkerEvent } from "./events.js";

export interface WorkerQueues {
	mailboxes: FifoQueueProducer<ImapEvent>;
	messages: FifoQueueProducer<ImapEvent>;
	body: DelayingQueueProducer<ImapEvent & TriedBefore>;
	mailboxManagement: QueueProducer<ImapEvent>;
	messageManagement: DelayingQueueProducer<WorkerEvent & TriedBefore>;
}
