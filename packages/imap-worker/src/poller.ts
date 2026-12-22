import { createLogger } from "@remit/logger";
import { startMetricsServer } from "@remit/logger-lambda/metrics";
import { installNodeLogger } from "@remit/logger-lambda/node";
import { runQueuePoller } from "@remit/sqs-client/poller";
import { env } from "expect-env";
import { handler } from "./index.js";
import { queueDeliveryLimits } from "./sqs-queues.js";

installNodeLogger();

/**
 * Production queue poller — the deployed form of `e2e-processor-shim.ts`.
 * Polls every imap-worker queue and invokes the production Lambda handler.
 */
const log = createLogger();

// /metrics and nothing else, on the compose network (standalone-observability
// D2). No health route on it: worker liveness is a heartbeat file, which keeps
// answering when this server does not.
startMetricsServer();

await queueDeliveryLimits();

await runQueuePoller({
	log,
	targets: [
		{
			queueUrl: env.SQS_QUEUE_URL_MAILBOXES,
			handler,
			functionName: "imap-worker-mailboxes",
		},
		{
			queueUrl: env.SQS_QUEUE_URL_MESSAGES,
			handler,
			functionName: "imap-worker-messages",
		},
		{
			queueUrl: env.SQS_QUEUE_URL_FLAGS,
			handler,
			functionName: "imap-worker-flags",
		},
		{
			queueUrl: env.SQS_QUEUE_URL_BODY,
			handler,
			functionName: "imap-worker-body",
		},
		{
			queueUrl: env.SQS_QUEUE_URL_MAILBOX_MGMT,
			handler,
			functionName: "imap-worker-mailbox-mgmt",
		},
		{
			queueUrl: env.SQS_QUEUE_URL_MESSAGE_MGMT,
			handler,
			functionName: "imap-worker-message-mgmt",
		},
	],
});
