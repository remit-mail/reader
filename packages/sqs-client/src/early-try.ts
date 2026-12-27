import {
	ChangeMessageVisibilityCommand,
	GetQueueAttributesCommand,
	type SQSClient,
} from "@aws-sdk/client-sqs";
import { readDeliveryLimit } from "./delivery-limit.js";

/** What a job gets without an early try: at once, and after one and two holds. */
const USUAL_TRIES = 3;

export interface FailedJob {
	readonly receiptHandle: string;
	readonly receiveCount: number;
	readonly firstReceivedAt: number;
}

/**
 * Gives a failed job one more try between its first and its second, after the
 * time that the queue itself sets. A FIFO queue holds back every later job of
 * the group until then.
 *
 * The usual tries stay where they were, `holdSeconds` apart, so a longer fault
 * has as much time to pass as before. A queue that allows no more than those has
 * no try to spare, and its jobs wait as they did. That is what a server has that
 * got new images and kept its `queues.json`.
 */
export const readEarlyTry = async (
	sqs: SQSClient,
	queueUrl: string,
	holdSeconds: number,
): Promise<(job: FailedJob) => Promise<void>> => {
	if ((await readDeliveryLimit(queueUrl)) <= USUAL_TRIES) return async () => {};
	const { Attributes } = await sqs.send(
		new GetQueueAttributesCommand({
			QueueUrl: queueUrl,
			AttributeNames: ["VisibilityTimeout"],
		}),
	);
	const nextTryAfterSeconds = [
		Number(Attributes?.VisibilityTimeout),
		holdSeconds,
	];
	return async ({ receiptHandle, receiveCount, firstReceivedAt }) => {
		const after = nextTryAfterSeconds[receiveCount - 1];
		if (after === undefined) return;
		const wait = firstReceivedAt + after * 1000 - Date.now();
		await sqs.send(
			new ChangeMessageVisibilityCommand({
				QueueUrl: queueUrl,
				ReceiptHandle: receiptHandle,
				VisibilityTimeout: Math.max(0, Math.ceil(wait / 1000)),
			}),
		);
	};
};
