import type { RemitClient } from "@remit/backend/client";
import type { AccountItem } from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { restoreSourcePlacement } from "@remit/mailbox-service";
import { tellChangeUndone } from "../change-undone.js";

/**
 * Says on the original that a copy of it was not made, and tells the app.
 *
 * Only `abandonedMutation` is written. A copy says nothing about where its original
 * is, so `syncStatus` stays what it was, and a sync goes on as before. A move that is
 * under way keeps the mark (`updateUid`). An original whose own move, delete or erase
 * has no answer yet keeps saying that, because the search depends on it.
 *
 * A permanent delete that waits behind the copy was asked for by a person who counted
 * on the copy, so the original comes back in its folder.
 */
export const showCopyNotMade = async (
	client: Pick<RemitClient, "accountSetting" | "message">,
	account: AccountItem,
	messageId: string,
): Promise<void> => {
	const { message } = client;
	const isShown =
		(await message.transitionPlacement(
			messageId,
			{
				status: [MessageStatus.active, MessageStatus.moving],
				abandonedMutation: MessageMutation.none,
			},
			{ abandonedMutation: MessageMutation.copy },
		)) ??
		(await message.transitionPlacement(
			messageId,
			{
				status: MessageStatus.active,
				syncStatus: MessageSyncStatus.abandoned,
			},
			{ abandonedMutation: MessageMutation.copy },
		));
	if (!isShown) {
		const [original] = await message.get([messageId]);
		if (original?.status === MessageStatus.deleting) {
			const { mailboxId, uid } = original;
			await restoreSourcePlacement(
				{ messageService: message },
				{
					messageId,
					sourceMailboxId: mailboxId,
					uid,
					syncStatus: MessageSyncStatus.synced,
					abandonedMutation: MessageMutation.copy,
					expected: {
						status: MessageStatus.deleting,
						syncStatus: MessageSyncStatus.pending,
						abandonedMutation: MessageMutation.delete,
						mailboxId,
						uid,
					},
				},
			);
		}
	}
	await tellChangeUndone(client, account);
};
