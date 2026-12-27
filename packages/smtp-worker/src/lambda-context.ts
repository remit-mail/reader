import { providerPlugins } from "@remit/backend/provider-plugins";
import { logger } from "@remit/logger";
import { recordSmtpFailure } from "@remit/logger-lambda/metrics";
import {
	createAccessTokenService,
	providersFromSettings,
} from "@remit/mail-oauth-service";
import { createSecretsService } from "@remit/secrets-service";
import { createKmsDataKeyProvider } from "@remit/secrets-service/kms";
import { directSmtpSocket } from "@remit/smtp-service";
import { attemptBudget } from "@remit/sqs-client/attempt-budget";
import { createStandardQueueProducer } from "@remit/sqs-client/producer";
import { createStorageService } from "@remit/storage-service/s3";
import { env } from "expect-env";
import { buildDataPortsFromEnv } from "./data-ports.js";
import { createAttachmentReader } from "./handlers/attachment-storage.js";
import type { SendMessageContext } from "./handlers/send-message.js";

export const getSendMessageMaxAttempts = (
	processEnv: NodeJS.ProcessEnv = process.env,
): number => attemptBudget("SEND_MESSAGE_MAX_ATTEMPTS", 3, processEnv);

export const buildLambdaSendContext = async (): Promise<SendMessageContext> => {
	const providers = providersFromSettings(providerPlugins, process.env, logger);
	return {
		ports: await buildDataPortsFromEnv(),
		secrets: createSecretsService(createKmsDataKeyProvider(env.KMS_KEY_ID)),
		storage: createAttachmentReader(process.env, createStorageService),
		messageManagement: createStandardQueueProducer({
			queueUrl: env.SQS_QUEUE_URL_MESSAGE_MGMT,
		}),
		tokenService: createAccessTokenService(providers, logger),
		providers,
		getSocket: directSmtpSocket,
		maxAttempts: getSendMessageMaxAttempts(),
		turns: new Map(),
		recordSmtpFailure,
	};
};
