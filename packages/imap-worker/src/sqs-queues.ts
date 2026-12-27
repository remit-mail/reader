import { queueNameFromEventSource } from "@remit/logger-lambda/metrics";
import { readDeliveryLimit } from "@remit/sqs-client/delivery-limit";
import {
	createFifoQueueProducer,
	createStandardQueueProducer,
} from "@remit/sqs-client/producer";
import { env } from "expect-env";
import type { WorkerQueues } from "./queues.js";
import { RUN_LATER_AFTER_SECONDS } from "./run-later.js";

export type WorkerQueueUrls = Record<
	Exclude<keyof WorkerQueues, "bodyLater" | "messageManagementLater">,
	string
>;

export const workerQueueUrlsFromEnv = (): WorkerQueueUrls => ({
	mailboxes: env.SQS_QUEUE_URL_MAILBOXES,
	messages: env.SQS_QUEUE_URL_MESSAGES,
	body: env.SQS_QUEUE_URL_BODY,
	mailboxManagement: env.SQS_QUEUE_URL_MAILBOX_MGMT,
	messageManagement: env.SQS_QUEUE_URL_MESSAGE_MGMT,
});

export const sqsWorkerQueues = (urls: WorkerQueueUrls): WorkerQueues => ({
	mailboxes: createFifoQueueProducer({ queueUrl: urls.mailboxes }),
	messages: createFifoQueueProducer({ queueUrl: urls.messages }),
	body: createStandardQueueProducer({ queueUrl: urls.body }),
	mailboxManagement: createStandardQueueProducer({
		queueUrl: urls.mailboxManagement,
	}),
	messageManagement: createStandardQueueProducer({
		queueUrl: urls.messageManagement,
	}),
	bodyLater: createStandardQueueProducer({
		queueUrl: urls.body,
		delaySeconds: RUN_LATER_AFTER_SECONDS,
	}),
	messageManagementLater: createStandardQueueProducer({
		queueUrl: urls.messageManagement,
		delaySeconds: RUN_LATER_AFTER_SECONDS,
	}),
});

const deliveryLimits = new Map<string, number>();

/** The delivery limit of the worker queue with this name, read once. */
export const deliveryLimitOf = async (queueName: string): Promise<number> => {
	const known = deliveryLimits.get(queueName);
	if (known !== undefined) return known;
	const queueUrl = Object.values(workerQueueUrlsFromEnv()).find(
		(url) => queueNameFromEventSource(url) === queueName,
	);
	if (!queueUrl) throw new Error(`${queueName} is not a queue of this worker`);
	const limit = await readDeliveryLimit(queueUrl);
	deliveryLimits.set(queueName, limit);
	return limit;
};
