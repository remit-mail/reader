import type { RemitClient } from "@remit/backend/client";
import type { MessageItem } from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	awaitsOwnErase,
	isBeingErased,
	sourcesOfWaitingCopies,
} from "@remit/mailbox-service";

/**
 * The row, marked so that no move and no copy starts from it, or nothing when
 * the person took its mail out of the folder. A move out that gave up leaves the
 * folder as the row's last source, and that mail stays: the person wanted it
 * elsewhere.
 */
export const holdAgainstMoves = async (
	message: Pick<RemitClient["message"], "transitionPlacement">,
	row: MessageItem,
	mailboxId: string,
): Promise<MessageItem | undefined> => {
	if (row.mailboxId !== mailboxId) return undefined;
	if (row.status !== MessageStatus.active) return row;
	if (row.originalMailboxId === mailboxId) return undefined;
	// Lost when the person took the mail out since the read, also when that move
	// has given up by now.
	return message.transitionPlacement(
		row.messageId,
		{
			status: MessageStatus.active,
			mailboxId,
			uid: row.uid,
			originalMailboxId: row.originalMailboxId ?? null,
		},
		{
			status: MessageStatus.deleting,
			syncStatus: MessageSyncStatus.pending,
			abandonedMutation: MessageMutation.none,
		},
	);
};

/**
 * Claim the mails of these marked rows, right before the erase, and answer with
 * every row of the mails it claimed. The answer is the only permission to erase
 * (imap-mutations R3).
 *
 * The waiting copies are read after the marks. No copy starts from a marked row,
 * and the claim takes only rows that nobody wrote to since they were read, so no
 * copy can be missing from that read.
 */
export const claimForErase = async (
	message: RemitClient["message"],
	accountId: string,
	mailboxId: string,
	marked: readonly MessageItem[],
): Promise<MessageItem[]> => {
	const claimed: MessageItem[] = [];
	let open = marked;
	while (open.length > 0) {
		const copied = await sourcesOfWaitingCopies(
			message,
			accountId,
			open.map(({ messageId }) => messageId),
		);
		const neededUids = new Set(
			open
				.filter(({ messageId }) => copied.has(messageId))
				.map(({ uid }) => uid),
		);
		const free = open.filter(({ uid }) => !neededUids.has(uid));
		const won = await message.claimForErase(mailboxId, free);
		claimed.push(...won);

		// A row can lose to a write that left its mark alone, such as the category
		// of its mail. Only such a row is tried again.
		const wonIds = new Set(won.map(({ messageId }) => messageId));
		const readAt = new Map(
			free
				.filter(({ messageId }) => !wonIds.has(messageId))
				.map((row) => [row.messageId, row.updatedAt]),
		);
		open = (await message.get([...readAt.keys()])).filter(
			(row) =>
				row.updatedAt !== readAt.get(row.messageId) &&
				row.status === MessageStatus.deleting &&
				(!awaitsOwnErase(row) || isBeingErased(row)),
		);
	}
	return claimed;
};
