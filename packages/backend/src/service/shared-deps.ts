import type { SpamPipeline } from "@remit/data-ports";
import type { PushCalendarChangeEvent } from "@remit/data-ports/calendar-events";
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
import type {
	CalendarQueue,
	QueueName,
	RemitClientQueues,
	SyncQueueEvent,
} from "./queues.js";

export type SqsQueueUrls = Record<Exclude<QueueName, "calendar">, string>;

export const sqsQueueUrlsFromEnv = (): SqsQueueUrls => ({
	sync: env.SQS_QUEUE_URL,
	accountFanout: env.SQS_QUEUE_URL_ACCOUNT_FANOUT,
	smtp: env.SQS_QUEUE_URL_SMTP,
	messageManagement: env.SQS_QUEUE_URL_MESSAGE_MGMT,
	body: env.SQS_QUEUE_URL_BODY,
});

/**
 * A self-hosted server has no queue for calendars, so a read goes where the sync
 * of a mailbox goes and a change where the moves go. A read has a group of its
 * own there, so a provider that is slow doesn't hold up the mail of its account.
 */
export const calendarJobsOn = ({
	sync,
	messageManagement,
}: Pick<RemitClientQueues, "sync" | "messageManagement">): CalendarQueue => ({
	send: ({ body }) =>
		body.type === "SYNC_CALENDAR"
			? sync.send({
					body,
					groupId: body.calendarId ?? `calendars:${body.accountId}`,
					deduplicationId: body.eventId,
				})
			: messageManagement.send({ body }),
});

export const sqsQueues = (urls: SqsQueueUrls): RemitClientQueues => {
	const mail = {
		sync: createFifoQueueProducer<SyncQueueEvent>({ queueUrl: urls.sync }),
		messageManagement: createStandardQueueProducer<
			PlacementMovePushEvent | PushCalendarChangeEvent
		>({ queueUrl: urls.messageManagement }),
	};
	return {
		...mail,
		accountFanout: createStandardQueueProducer({
			queueUrl: urls.accountFanout,
		}),
		smtp: createStandardQueueProducer({ queueUrl: urls.smtp }),
		body: createStandardQueueProducer({ queueUrl: urls.body }),
		calendar: calendarJobsOn(mail),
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
	};
};
