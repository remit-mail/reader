import type { RefusedForNowError } from "@remit/mailbox-service";
import type { ProcessContext } from "./context.js";
import type { WorkerEvent } from "./events.js";

/** As long as SQS holds back a message at most. */
const RUN_LATER_AFTER_SECONDS = 15 * 60;

/**
 * Sees to it that a job runs again that the mail server refused for now, with all its
 * tries, however long the server goes on. Each job has one owner that sends it again:
 * the scheduler where it does that anyway, and otherwise the queue. `triedBefore`
 * tells the next try that this one may have reached the server.
 */
export const runLater = async (
	event: Exclude<WorkerEvent, { type: "DELETE_ACCOUNT_OBJECTS" }>,
	{ queues, metrics, log }: ProcessContext,
	error: RefusedForNowError,
): Promise<void> => {
	switch (event.type) {
		// The job fails, as any sync that gets no answer.
		case "SYNC_MAILBOXES":
		case "SYNC_MESSAGES":
			throw error;
		// The rows still wait, and `redriveStrandedPlacements` sends them again.
		case "MESSAGE_MOVE":
		case "MESSAGE_DELETE":
		case "PLACEMENT_MOVE_PUSH":
		case "EMPTY_TRASH":
			break;
		case "SYNC_MESSAGE_BODY":
			await queues.body.sendLater(
				{ body: { ...event, triedBefore: true } },
				RUN_LATER_AFTER_SECONDS,
			);
			break;
		default:
			await queues.messageManagement.sendLater(
				{ body: { ...event, triedBefore: true } },
				RUN_LATER_AFTER_SECONDS,
			);
	}
	metrics.imapFailure(event.type, error.kind, 1);
	log.warn(
		{ accountId: event.accountId, eventType: event.type, error },
		"The mail server refuses for now; the job runs again later",
	);
};
