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
	/**
	 * SQS's own delivery count for the record carrying this event (1 on first
	 * delivery). Read by SEND_MESSAGE so it knows from it when this is the
	 * last attempt before the queue's own redrive policy would DLQ the
	 * record, so it can resolve retry exhaustion into a terminal outcome
	 * (issue #951) instead of dead-lettering blindly.
	 */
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
