import type { RemitClient } from "@remit/backend/client";
import type { MessageItem, PlacementPredicate } from "@remit/data-ports";
import {
	MailboxCursorState,
	MessageMutation,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { restoreSourcePlacement } from "@remit/mailbox-service";

/**
 * Give a delete up on the local rows alone; it needs no connection. The row
 * goes back to its folder only while it still says what `expected` names, so a
 * newer operation on the same message keeps it.
 *
 * No listing rows left is a permanent delete marked before they were kept until
 * the erase. They are denormalized off an envelope only the sync path shapes, so
 * restoring the message alone would leave mail nothing can list. The local
 * removal finishes instead, and the folder's cursor is tripped, because only a
 * rebuild lists mail from below the sync watermark again.
 */
export const giveBackDelete = async (
	client: Pick<RemitClient, "mailbox" | "message" | "threadMessage">,
	input: {
		accountId: string;
		accountConfigId: string;
		messageId: string;
		mailboxId: string;
		uid: number;
		expected: PlacementPredicate;
		syncStatus: MessageItem["syncStatus"];
	},
): Promise<"restored" | "removed" | "superseded"> => {
	const { accountId, messageId, mailboxId, uid, expected, syncStatus } = input;
	const listings = await client.threadMessage.findAllByMessageId(
		input.accountConfigId,
		messageId,
	);
	if (listings.length > 0) {
		return restoreSourcePlacement(
			{ messageService: client.message },
			{
				messageId,
				sourceMailboxId: mailboxId,
				uid,
				syncStatus,
				abandonedMutation:
					syncStatus === MessageSyncStatus.abandoned
						? MessageMutation.delete
						: MessageMutation.none,
				expected,
			},
		);
	}
	if (!(await client.message.deleteIfPlacement(messageId, expected))) {
		return "superseded";
	}
	await client.mailbox.update(accountId, mailboxId, {
		cursorState: MailboxCursorState.cursor_invalid,
	});
	return "removed";
};
