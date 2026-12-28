import type { Logger } from "@remit/logger";
import type { SmtpEvent } from "./events.js";
import {
	handleDeadSendMessage,
	handleSendMessage,
	type SendMessageContext,
} from "./handlers/send-message.js";

export const processEvent = async (
	event: SmtpEvent,
	log: Logger,
	ctx: SendMessageContext,
	/** How often the queue delivered this job, 1 the first time. */
	receiveCount: number,
): Promise<void> => {
	switch (event.type) {
		case "SEND_MESSAGE":
			return handleSendMessage(event, ctx, receiveCount);
		case "PROCESS_OUTBOX":
			// Future: batch process all queued messages
			log.info(
				{ accountId: event.accountId },
				"PROCESS_OUTBOX not yet implemented",
			);
			return;
		default:
			throw new Error(`Unknown event type: ${(event as SmtpEvent).type}`);
	}
};

/** An event the queue gave up on. Only a send leaves something to settle. */
export const processDeadLetter = async (
	event: SmtpEvent,
	ctx: SendMessageContext,
): Promise<void> => {
	if (event.type !== "SEND_MESSAGE") {
		throw new Error(`Unexpected dead-letter event type: ${event.type}`);
	}
	await handleDeadSendMessage(event, ctx);
};
