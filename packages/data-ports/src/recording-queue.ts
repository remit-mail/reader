import type {
	DelayingQueueProducer,
	FifoQueueProducer,
	GroupedQueueProducer,
	QueueBatchResult,
	QueueMessage,
} from "./interfaces/queue.js";

export interface RecordedMessage {
	body: Record<string, unknown>;
	groupId: string | undefined;
	deduplicationId: string | undefined;
	/** Only on a message that the queue holds back. */
	delaySeconds?: number;
}

export interface RecordingQueue extends DelayingQueueProducer<unknown> {
	readonly fifo: FifoQueueProducer<unknown>;
	readonly grouped: GroupedQueueProducer<unknown>;
	readonly sent: RecordedMessage[];
	readonly answer: (next: () => Promise<unknown>) => void;
	readonly refuse: (positions: readonly number[]) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (message: object, field: string): string | undefined => {
	const value: unknown = Reflect.get(message, field);
	return typeof value === "string" ? value : undefined;
};

const recorded = (message: QueueMessage<unknown>): RecordedMessage => {
	const body: unknown = JSON.parse(JSON.stringify(message.body));
	if (!isRecord(body)) throw new Error("A queued body must be an object");
	return {
		body,
		groupId: stringField(message, "groupId"),
		deduplicationId: stringField(message, "deduplicationId"),
	};
};

export const recordingQueue = (): RecordingQueue => {
	const sent: RecordedMessage[] = [];
	let answer: () => Promise<unknown> = async () => ({});
	let refused: ReadonlySet<number> = new Set();
	const send = async (message: QueueMessage<unknown>): Promise<void> => {
		sent.push(recorded(message));
		await answer();
	};
	const sendLater = async (
		message: QueueMessage<unknown>,
		delaySeconds: number,
	): Promise<void> => {
		sent.push({ ...recorded(message), delaySeconds });
		await answer();
	};
	const sendBatch = async (
		messages: readonly QueueMessage<unknown>[],
	): Promise<QueueBatchResult> => {
		sent.push(...messages.map(recorded));
		await answer();
		return { refused };
	};
	return {
		kind: "Standard",
		fifo: { kind: "Fifo", send, sendBatch },
		grouped: { kind: "Grouped", send, sendBatch },
		sent,
		answer: (next) => {
			answer = next;
		},
		refuse: (positions) => {
			refused = new Set(positions);
		},
		send,
		sendLater,
		sendBatch,
	};
};

export const failingQueue = (error: unknown): RecordingQueue => {
	const queue = recordingQueue();
	queue.answer(async () => {
		throw error;
	});
	return queue;
};
