import type { FifoQueueProducer, QueueProducer } from "@remit/data-ports";
import type { ImapEvent, TriedBefore, WorkerEvent } from "./events.js";

export interface WorkerQueues {
	mailboxes: FifoQueueProducer<ImapEvent>;
	messages: FifoQueueProducer<ImapEvent>;
	body: QueueProducer<ImapEvent>;
	mailboxManagement: QueueProducer<ImapEvent>;
	messageManagement: QueueProducer<WorkerEvent>;
	/** The two below hold back each job for `RUN_LATER_AFTER_SECONDS`. */
	bodyLater: QueueProducer<WorkerEvent & TriedBefore>;
	messageManagementLater: QueueProducer<WorkerEvent & TriedBefore>;
}
