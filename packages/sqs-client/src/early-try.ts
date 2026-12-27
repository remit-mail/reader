import {
	ChangeMessageVisibilityCommand,
	GetQueueAttributesCommand,
	type SQSClient,
} from "@aws-sdk/client-sqs";
import { readDeliveryLimit } from "./delivery-limit.js";

/** What a job gets without an early try. */
const USUAL_TRIES = 3;

export interface FailedJob {
	readonly receiptHandle: string;
	readonly receiveCount: number;
}

/**
 * Gives a job back after its first failure, for the time that the queue itself
 * sets. A FIFO queue holds back every later job of the group until then. That time
 * runs from the failure, and not from the start of the job.
 *
 * After a later failure the job waits as long as on any other queue, so a longer
 * fault has as much time to pass as before. A queue that allows no more than the
 * usual tries has none to spare, and its jobs wait as they did. That is what a
 * server has that got new images and kept its `queues.json`.
 */
export const readEarlyTry = async (
	sqs: SQSClient,
	queueUrl: string,
): Promise<(job: FailedJob) => Promise<void>> => {
	if ((await readDeliveryLimit(queueUrl)) <= USUAL_TRIES) return async () => {};
	const { Attributes } = await sqs.send(
		new GetQueueAttributesCommand({
			QueueUrl: queueUrl,
			AttributeNames: ["VisibilityTimeout"],
		}),
	);
	return async ({ receiptHandle, receiveCount }) => {
		if (receiveCount > 1) return;
		await sqs.send(
			new ChangeMessageVisibilityCommand({
				QueueUrl: queueUrl,
				ReceiptHandle: receiptHandle,
				VisibilityTimeout: Number(Attributes?.VisibilityTimeout),
			}),
		);
	};
};
