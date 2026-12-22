import { queueNameFromEventSource } from "@remit/logger-lambda/metrics";
import { readDeliveryLimit } from "@remit/sqs-client/delivery-limit";
import {
	createFifoQueueProducer,
	createStandardQueueProducer,
} from "@remit/sqs-client/producer";
import { env } from "expect-env";
import type { WorkerQueues } from "./queues.js";

export type WorkerQueueUrls = Record<keyof WorkerQueues, string>;

export const workerQueueUrlsFromEnv = (): WorkerQueueUrls => ({
	mailboxes: env.SQS_QUEUE_URL_MAILBOXES,
	messages: env.SQS_QUEUE_URL_MESSAGES,
	flags: env.SQS_QUEUE_URL_FLAGS,
	body: env.SQS_QUEUE_URL_BODY,
	mailboxManagement: env.SQS_QUEUE_URL_MAILBOX_MGMT,
	messageManagement: env.SQS_QUEUE_URL_MESSAGE_MGMT,
});

export const sqsWorkerQueues = (urls: WorkerQueueUrls): WorkerQueues => ({
	mailboxes: createFifoQueueProducer({ queueUrl: urls.mailboxes }),
	messages: createFifoQueueProducer({ queueUrl: urls.messages }),
	flags: createFifoQueueProducer({ queueUrl: urls.flags }),
	body: createStandardQueueProducer({ queueUrl: urls.body }),
	mailboxManagement: createStandardQueueProducer({
		queueUrl: urls.mailboxManagement,
	}),
	messageManagement: createStandardQueueProducer({
		queueUrl: urls.messageManagement,
	}),
});

let limits: Promise<ReadonlyMap<string, number>> | undefined;

/**
 * Every worker queue's delivery limit, by queue name. The poller reads them
 * before its first receive, so no delivery is taken without its limit known. A
 * queue server that restarts with other limits also ends the open receives, and
 * the worker restarts with it.
 */
export const queueDeliveryLimits = (): Promise<ReadonlyMap<string, number>> => {
	limits ??= Promise.all(
		Object.values(workerQueueUrlsFromEnv()).map(
			async (url) =>
				[queueNameFromEventSource(url), await readDeliveryLimit(url)] as const,
		),
	).then((entries) => new Map(entries));
	return limits;
};
