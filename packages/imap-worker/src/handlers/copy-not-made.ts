import type { IMessageRepository } from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	REFUSED_SYNC_STATUS,
	restoreSourcePlacement,
} from "@remit/mailbox-service";

/**
 * Says on the original that a copy of it was not made.
 *
 * Only `abandonedMutation` is written. A copy says nothing about where its original
 * is, so `syncStatus` stays what it was, and a sync goes on as before. A move that is
 * under way keeps the mark (`updateUid`). It replaces that of a move or delete that was
 * refused, or whose search ended in doubt. An original whose own move, delete or erase
 * has no answer yet keeps saying that, because the search depends on it.
 *
 * A delete for good that waits behind the copy was asked for by a person who counted
 * on the copy, so the original comes back in its folder. One that began keeps its
 * claim, which only the server's answer ends.
 */
export const showCopyNotMade = async (
	messageService: Pick<IMessageRepository, "get" | "transitionPlacement">,
	messageId: string,
): Promise<void> => {
	const mark = { abandonedMutation: MessageMutation.copy };
	const isMarked =
		(await messageService.transitionPlacement(
			messageId,
			{
				status: [MessageStatus.active, MessageStatus.moving],
				abandonedMutation: MessageMutation.none,
			},
			mark,
		)) ??
		(await messageService.transitionPlacement(
			messageId,
			{
				status: MessageStatus.active,
				syncStatus: [MessageSyncStatus.abandoned, REFUSED_SYNC_STATUS],
			},
			mark,
		));
	if (isMarked) return;

	const [original] = await messageService.get([messageId]);
	if (original?.status !== MessageStatus.deleting) return;
	const { mailboxId, uid } = original;
	await restoreSourcePlacement(
		{ messageService },
		{
			messageId,
			sourceMailboxId: mailboxId,
			uid,
			syncStatus: MessageSyncStatus.synced,
			...mark,
			expected: {
				status: MessageStatus.deleting,
				syncStatus: MessageSyncStatus.pending,
				mailboxId,
				uid,
			},
		},
	);
};
