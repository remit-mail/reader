import { createLogger } from "@remit/logger";
import { startMetricsServer } from "@remit/logger-lambda/metrics";
import { installNodeLogger } from "@remit/logger-lambda/node";
import { runQueuePoller } from "@remit/sqs-client/poller";
import { pollTargets } from "./poll-targets.js";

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

await runQueuePoller({ log, targets: pollTargets });

// Every job is done. The mail connections that are kept for the next one would hold
// the process for minutes, and a stop would then have to kill it.
process.exit(0);
