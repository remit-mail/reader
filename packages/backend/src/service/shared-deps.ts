import { getHeapStatistics } from "node:v8";
import type {
	FifoQueueProducer,
	QueueProducer,
	SpamPipeline,
} from "@remit/data-ports";
import type {
	PushCalendarChangeEvent,
	SyncCalendarEvent,
} from "@remit/data-ports/calendar-events";
import type { ProviderList } from "@remit/mail-oauth-service";
import type { PlacementMovePushEvent } from "@remit/mailbox-service";
import { nodeTransport } from "@remit/mailbox-service/node-transport";
import {
	createCachedDataKeyProvider,
	createSecretsService,
} from "@remit/secrets-service";
import {
	createKmsDataKeyProvider,
	FAKE_KMS_KEY_ID,
} from "@remit/secrets-service/kms";
import { directSmtpSocket } from "@remit/smtp-service";
import {
	createFifoQueueProducer,
	createStandardQueueProducer,
} from "@remit/sqs-client/producer";
import { createStorageService } from "@remit/storage-service/s3";
import { env } from "expect-env";
import {
	type ClassificationDefaultStore,
	passwordConnectionScope,
	type RemitClientSharedDeps,
} from "./create-remit-client.js";
import type { CalendarQueue, QueueName, RemitClientQueues } from "./queues.js";

export type SqsQueueUrls = Record<QueueName, string>;

export const sqsQueueUrlsFromEnv = (): SqsQueueUrls => ({
	sync: env.SQS_QUEUE_URL,
	// Flags are sent from the mail queue now, so this one is free. Every server
	// already has it. A new queue would be missing where an update brought only
	// the images, and the mail worker stops on a queue that isn't there.
	calendar: env.SQS_QUEUE_URL_FLAGS,
	accountFanout: env.SQS_QUEUE_URL_ACCOUNT_FANOUT,
	smtp: env.SQS_QUEUE_URL_SMTP,
	messageManagement: env.SQS_QUEUE_URL_MESSAGE_MGMT,
	body: env.SQS_QUEUE_URL_BODY,
});

/**
 * A self-hosted server takes one job of a queue at a time. A read of a calendar
 * can take minutes, so it has a queue of its own and holds up nobody's mail. A
 * change is short, and goes where the moves go.
 */
export const calendarJobsOn = ({
	reads,
	messageManagement,
}: {
	reads: FifoQueueProducer<SyncCalendarEvent>;
	messageManagement: QueueProducer<PushCalendarChangeEvent>;
}): CalendarQueue => ({
	send: ({ body }) =>
		body.type === "SYNC_CALENDAR"
			? reads.send({
					body,
					groupId: body.calendarId ?? `calendars:${body.accountId}`,
					deduplicationId: body.eventId,
				})
			: messageManagement.send({ body }),
});

export const sqsQueues = (urls: SqsQueueUrls): RemitClientQueues => {
	const messageManagement = createStandardQueueProducer<
		PlacementMovePushEvent | PushCalendarChangeEvent
	>({ queueUrl: urls.messageManagement });
	return {
		sync: createFifoQueueProducer({ queueUrl: urls.sync }),
		messageManagement,
		accountFanout: createStandardQueueProducer({
			queueUrl: urls.accountFanout,
		}),
		smtp: createStandardQueueProducer({ queueUrl: urls.smtp }),
		body: createStandardQueueProducer({ queueUrl: urls.body }),
		calendar: calendarJobsOn({
			reads: createFifoQueueProducer({ queueUrl: urls.calendar }),
			messageManagement,
		}),
	};
};

export const buildSharedDeps = (
	queues: RemitClientQueues,
	classificationDefault: ClassificationDefaultStore,
	spamPipeline: SpamPipeline,
	providers: ProviderList,
): RemitClientSharedDeps => {
	const imapTransport = nodeTransport();
	return {
		storage: createStorageService(),
		secrets: createSecretsService(
			createCachedDataKeyProvider(
				createKmsDataKeyProvider(process.env.KMS_KEY_ID ?? FAKE_KMS_KEY_ID),
			),
		),
		connectionScope: passwordConnectionScope(imapTransport),
		mailTransports: { imap: () => imapTransport, smtp: directSmtpSocket },
		queues,
		classificationDefault,
		spamPipeline,
		providers,
		maxMailTextBytes: Math.floor(getHeapStatistics().heap_size_limit / 16),
	};
};
