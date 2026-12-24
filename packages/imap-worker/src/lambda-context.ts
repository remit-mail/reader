import { getClient } from "@remit/backend/client";
import { providersFromEnv } from "@remit/backend/providers-from-env";
import type { IMailboxLockRepository } from "@remit/data-ports";
import type { Logger } from "@remit/logger";
import { recordImapFailure } from "@remit/logger-lambda/metrics";
import { createAccessTokenService } from "@remit/mail-oauth-service";
import { env } from "expect-env";
import { imapWorkerConfigFromEnv, poolOptionsFromEnv } from "./config-env.js";
import { createConnectionPool } from "./connection-pool.js";
import { createConnectionScopeWithCredentials } from "./connection-scope.js";
import type { ProcessContext, WorkerMetrics } from "./context.js";
import { createEmitEvent, type EmitEvent } from "./emit.js";
import type { WorkerQueues } from "./queues.js";
import { s3AccountObjects } from "./s3-account-objects.js";
import { sqsWorkerQueues, workerQueueUrlsFromEnv } from "./sqs-queues.js";

export const lambdaMetrics: WorkerMetrics = { imapFailure: recordImapFailure };

export const lambdaEmitEvent = (
	queues: WorkerQueues,
	mailboxLock: IMailboxLockRepository,
): EmitEvent =>
	createEmitEvent({ queues, mailboxLock, metrics: lambdaMetrics });

const buildContext = async (log: Logger): Promise<ProcessContext> => {
	const providers = providersFromEnv(process.env);
	return {
		client: await getClient(),
		queues: sqsWorkerQueues(workerQueueUrlsFromEnv()),
		pool: createConnectionPool(
			poolOptionsFromEnv(process.env),
			createConnectionScopeWithCredentials,
		),
		metrics: lambdaMetrics,
		config: imapWorkerConfigFromEnv(process.env),
		log,
		oauth: createAccessTokenService(providers),
		providers,
		accountObjects: s3AccountObjects(() => env.S3_BUCKET_NAME),
	};
};

let context: Promise<ProcessContext> | undefined;

export const lambdaProcessContext = (log: Logger): Promise<ProcessContext> => {
	context ??= buildContext(log);
	return context;
};
