export interface QueueMessage<T> {
	readonly body: T;
}

export interface GroupedQueueMessage<T> extends QueueMessage<T> {
	readonly groupId: string;
}

export interface FifoQueueMessage<T> extends GroupedQueueMessage<T> {
	readonly deduplicationId: string;
}

export interface QueueBatchResult {
	readonly refused: ReadonlySet<number>;
}

// The smallest batch every queue backend accepts (SQS caps a batch at ten).
export const QUEUE_BATCH_LIMIT = 10;

export type QueueKind = "Standard" | "Grouped" | "Fifo";

export interface QueueProducerOf<K extends QueueKind, M> {
	readonly kind: K;
	readonly send: (message: M) => Promise<void>;
	readonly sendBatch: (messages: readonly M[]) => Promise<QueueBatchResult>;
}

export type QueueProducer<T> = QueueProducerOf<"Standard", QueueMessage<T>>;

/**
 * A queue that can hold back a message. Not a field of the message: a host that
 * doesn't know the delay would drop it, and then the job runs again at once.
 */
export interface DelayingQueueProducer<T> extends QueueProducer<T> {
	/** SQS holds back a message for 15 minutes at most. */
	readonly sendLater: (
		message: QueueMessage<T>,
		delaySeconds: number,
	) => Promise<void>;
}

export type GroupedQueueProducer<T> = QueueProducerOf<
	"Grouped",
	GroupedQueueMessage<T>
>;

export type FifoQueueProducer<T> = QueueProducerOf<"Fifo", FifoQueueMessage<T>>;
