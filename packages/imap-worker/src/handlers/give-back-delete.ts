import type { RemitClient } from "@remit/backend/client";
import type { MessageItem, PlacementPredicate } from "@remit/data-ports";
import {
	MailboxCursorState,
	MessageMutation,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	type RestoreSourcePlacementOutcome,
	restoreSourcePlacement,
} from "@remit/mailbox-service";
import { findMailboxRow } from "../mailbox-row.js";

/**
 * Give a delete up on the local rows alone; it needs no connection. The row
 * goes back to its folder only while it still says what `expected` names, so a
 * newer operation on the same message keeps it.
 *
 * No listing rows left is a permanent delete marked before they were kept until
 * the erase. The message row stays, because its category and Undo folder exist
 * nowhere else, and only a rebuild lists mail from below the sync watermark
 * again. The rebuild is asked for first: a failure in between leaves the row
 * waiting for its delete rather than back in a folder that never lists it. A
 * folder that is gone has nothing to rebuild.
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
): Promise<RestoreSourcePlacementOutcome> => {
	const { accountId, messageId, mailboxId, uid, expected, syncStatus } = input;
	const listings = await client.threadMessage.findAllByMessageId(
		input.accountConfigId,
		messageId,
	);
	if (
		listings.length === 0 &&
		(await findMailboxRow(client.mailbox, accountId, mailboxId)).kind ===
			"present"
	) {
		await client.mailbox.update(accountId, mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});
	}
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
};
