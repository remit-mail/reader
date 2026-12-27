import type { RefusedForNowError } from "@remit/mailbox-service";
import type { ProcessContext } from "./context.js";
import type { WorkerEvent } from "./events.js";

/** How long a job waits while its mail server refuses for now: as long as SQS holds back a job at most. */
export const RUN_LATER_AFTER_SECONDS = 15 * 60;

/**
 * Puts a job that the mail server refused for now back in the queue as a new one, so
 * it has all its tries again, however long the server goes on. `triedBefore` tells
 * the next try that this one may have reached the server.
 */
export const runLater = async (
	event: Exclude<WorkerEvent, { type: "DELETE_ACCOUNT_OBJECTS" }>,
	{ queues, metrics, log }: ProcessContext,
	error: RefusedForNowError,
): Promise<void> => {
	// The scheduler asks for these again. They would pile up here.
	if (event.type === "SYNC_MAILBOXES" || event.type === "SYNC_MESSAGES") {
		throw error;
	}
	const queue =
		event.type === "SYNC_MESSAGE_BODY"
			? queues.bodyLater
			: queues.messageManagementLater;
	await queue.send({ body: { ...event, triedBefore: true } });
	metrics.imapFailure(event.type, error.kind, 1);
	log.warn(
		{ accountId: event.accountId, eventType: event.type, error },
		"The mail server refuses for now; the job runs again later",
	);
};
