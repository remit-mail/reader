import type { ThreadMessageItem } from "@remit/data-ports";

/**
 * Build the `set` and `composites` payload for the ThreadMessage update on a
 * MESSAGE_DELETE move-to-trash.
 *
 * The CURRENT row state goes in `composites`; the NEW values go in `set`.
 * ElectroDB uses `composites` to run the conditional check on the existing row
 * AND to compute the previous sort-key values needed to recompute the new ones.
 * Passing the NEW values in `composites` makes the conditional check fail with
 * ConditionalCheckFailedException, which ElectroDB wraps as NotFoundError, and
 * the caller silently drops the update. Same root cause as PR #186 fixed for
 * `flag-queue.ts`.
 */
export type ThreadMessageRowState = Pick<
	ThreadMessageItem,
	| "sentDate"
	| "mailboxId"
	| "isRead"
	| "isDeleted"
	| "hasStars"
	| "hasAttachment"
>;

const currentComposites = (threadMessage: ThreadMessageRowState) => ({
	sentDate: threadMessage.sentDate,
	mailboxId: threadMessage.mailboxId,
	isRead: threadMessage.isRead,
	isDeleted: threadMessage.isDeleted,
	hasStars: threadMessage.hasStars,
	hasAttachment: threadMessage.hasAttachment,
});

export const buildThreadMessageTrashUpdate = (
	threadMessage: ThreadMessageRowState,
	newUid: number,
	destinationMailboxId: string,
) => ({
	set: {
		uid: newUid,
		mailboxId: destinationMailboxId,
	},
	composites: currentComposites(threadMessage),
});
