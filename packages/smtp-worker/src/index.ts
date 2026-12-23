import { inspect } from "node:util";
import { createLogger } from "@remit/logger";
import {
	queueNameFromEventSource,
	recordQueueEvent,
	recordSmtpFailure,
} from "@remit/logger-lambda/metrics";
import { installNodeLogger, withTelemetry } from "@remit/logger-lambda/node";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import type { SmtpEvent } from "./events.js";
import { smtpFailureKind } from "./failure-kind.js";
import type { SendMessageContext } from "./handlers/send-message.js";
import { buildLambdaSendContext } from "./lambda-context.js";
import { processDeadLetter, processEvent } from "./processor.js";

installNodeLogger();

const log = createLogger();

let sendContext: Promise<SendMessageContext> | null = null;
const lambdaSendContext = (): Promise<SendMessageContext> => {
	sendContext ??= buildLambdaSendContext();
	return sendContext;
};

/**
 * Parse SQS's `ApproximateReceiveCount` record attribute (1 on first
 * delivery). Missing/malformed defaults to 1 so a record with no attribute
 * (e.g. an older local harness) is treated as a first attempt rather than
 * skipping straight to retry-exhaustion handling. Mirrors
 * `imap-worker/src/index.ts`'s `parseReceiveCount`.
 */
export const parseReceiveCount = (value: string | undefined): number => {
	const parsed = Number.parseInt(value ?? "1", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
};

const handlerOf = (
	run: (
		event: SmtpEvent,
		ctx: SendMessageContext,
		receiveCount: number,
	) => Promise<void>,
) =>
	withTelemetry(async (event: SQSEvent): Promise<SQSBatchResponse> => {
		const batchItemFailures: { itemIdentifier: string }[] = [];

		for (const record of event.Records) {
			const smtpEvent: SmtpEvent = JSON.parse(record.body);
			const receiveCount = parseReceiveCount(
				record.attributes?.ApproximateReceiveCount,
			);
			log.info("Processing SMTP event", {
				eventType: smtpEvent.type,
				eventId: smtpEvent.eventId,
				receiveCount,
			});

			const queue = queueNameFromEventSource(record.eventSourceARN);
			const sendStart = Date.now();
			const failed = await lambdaSendContext()
				.then((ctx) => run(smtpEvent, ctx, receiveCount))
				.then(() => {
					recordQueueEvent({
						queue,
						eventType: smtpEvent.type,
						outcome: "success",
						durationMs: Date.now() - sendStart,
					});
					return false;
				})
				.catch((error) => {
					log.error("SMTP event processing failed", {
						error: inspect(error),
						messageId: record.messageId,
					});
					recordQueueEvent({
						queue,
						eventType: smtpEvent.type,
						outcome: "failure",
						durationMs: Date.now() - sendStart,
					});
					recordSmtpFailure(smtpFailureKind(error));
					return true;
				});

			if (failed) {
				batchItemFailures.push({ itemIdentifier: record.messageId });
			}
		}

		return { batchItemFailures };
	});

export const handler = handlerOf((event, ctx, receiveCount) =>
	processEvent(event, log, ctx, receiveCount),
);

/**
 * The consumer of the send queue's dead-letter queue. In the same process as
 * `handler` on purpose: only there can it see which sends are still going on.
 */
export const deadLetterHandler = handlerOf(processDeadLetter);
