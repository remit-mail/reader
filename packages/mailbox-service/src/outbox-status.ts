import { mayHaveArrived, type OutboxMessageItem } from "@remit/data-ports";
import { ConflictError } from "@remit/data-ports/errors";
import { OutboxMessageStatus } from "@remit/domain-enums";

/**
 * Whether the message is still the user's to work on: nothing of it is on the
 * wire, so Send, Edit and its attachments all apply.
 *
 * One predicate for all three because they answer the same question, and
 * splitting them is what dead-ended a refused message. Sending took `failed`
 * while editing took only `draft`, so a message the server turned away for a
 * bad address could be re-sent unchanged or deleted, and nothing else — Retry
 * queued the same envelope, and Edit took a 409 on the flush that precedes the
 * send (#933).
 *
 * `unfiled` may have been delivered, so it is open only to a deliberate edit
 * and send; nothing re-sends it on its own. `queued` and `sending` are
 * mid-flight and `sent` was delivered.
 */
export const isOpenForWork = (status: OutboxMessageItem["status"]): boolean =>
	status === OutboxMessageStatus.draft ||
	status === OutboxMessageStatus.failed ||
	status === OutboxMessageStatus.blocked ||
	status === OutboxMessageStatus.unfiled;

/** Whether the person can send this message, while an earlier send may have delivered it. */
export const canArriveTwice = (message: OutboxMessageItem): boolean =>
	isOpenForWork(message.status) && mayHaveArrived(message);

const EARLIER_ATTEMPT_MAY_HAVE_ARRIVED =
	"An earlier attempt may have delivered this message, so check with the recipient before sending it again.";

/**
 * Why a message is not sent, for the person. The stored `lastError` is only about
 * the last attempt, and can say that it was not sent. The reason of an `unfiled`
 * message says itself that it may have arrived.
 */
export const outboxReasonOf = (
	message: OutboxMessageItem,
): string | undefined => {
	const { status, lastError } = message;
	if (status === OutboxMessageStatus.unfiled || !canArriveTwice(message))
		return lastError;
	return lastError === undefined
		? EARLIER_ATTEMPT_MAY_HAVE_ARRIVED
		: `${EARLIER_ATTEMPT_MAY_HAVE_ARRIVED} The last attempt: ${lastError}`;
};

const MAY_HAVE_ARRIVED_MESSAGE =
	"This message may already have arrived, so it was not changed or sent again.";

const ASK_THE_PERSON_MESSAGE =
	"Ask the person it is from: they can edit and send it from the Outbox in the app. Do not write it again as a new message unless they ask for that.";

/**
 * What to do with a message that may have arrived. The app shows its reason beside
 * the buttons that edit it and send it again. A caller that has not shown it asks
 * for a refusal. An edit and a send decide it on the same read their write is
 * conditional on, so a delivery that settles in between is refused too.
 */
export type MayHaveArrived = "Send" | "Refuse";

export const refuseIfItMayHaveArrived = (
	message: OutboxMessageItem,
	mayHaveArrived: MayHaveArrived,
): void => {
	if (!canArriveTwice(message) || mayHaveArrived === "Send") return;
	throw new ConflictError(
		[MAY_HAVE_ARRIVED_MESSAGE, outboxReasonOf(message), ASK_THE_PERSON_MESSAGE]
			.filter(Boolean)
			.join(" "),
	);
};
