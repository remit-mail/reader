import { createLogger } from "@remit/logger";
import { startMetricsServer } from "@remit/logger-lambda/metrics";
import { installNodeLogger } from "@remit/logger-lambda/node";
import { runQueuePoller } from "@remit/sqs-client/poller";
import { env } from "expect-env";
import { deadLetterHandler, handler } from "./index.js";

installNodeLogger();

/** Production queue poller — the deployed form of `e2e-processor-shim.ts`. */
const log = createLogger();

// /metrics and nothing else, on the compose network (standalone-observability
// D2). No health route on it: worker liveness is a heartbeat file, which keeps
// answering when this server does not.
startMetricsServer();

await runQueuePoller({
	log,
	targets: [
		{
			queueUrl: env.SQS_QUEUE_URL_SMTP,
			handler,
			functionName: "smtp-worker",
			// A mail doesn't wait for another one that hangs at the login. No more than
			// two, because Microsoft refuses a fourth connection from one mailbox, and
			// one that just ended can still count.
			loops: 2,
		},
		{
			queueUrl: `${env.SQS_QUEUE_URL_SMTP}-dlq`,
			handler: deadLetterHandler,
			functionName: "smtp-worker",
		},
	],
});
