import type { RemitClient } from "@remit/backend/client";
import type { MessageItem } from "@remit/data-ports";
import { deriveCopyMessageId } from "@remit/data-ports/id";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { awaitsOwnErase, isBeingErased } from "@remit/mailbox-service";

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

export interface EraseClaim {
	/** Every row of the mails that may be erased now. */
	claimed: MessageItem[];
	/** Rows whose mail a copy still has to be made from. */
	neededByCopy: MessageItem[];
}

/**
 * Claim the mails of these marked rows, right before the erase. The answer is
 * the only permission to erase (imap-mutations R3).
 *
 * The copies are read after the marks. No copy starts from a marked row, and the
 * claim takes only rows that nobody wrote to since they were read, so no copy
 * can be missing from that read.
 */
export const claimForErase = async (
	client: Pick<RemitClient, "mailbox" | "message">,
	accountId: string,
	mailboxId: string,
	marked: readonly MessageItem[],
): Promise<EraseClaim> => {
	const folderIds = (await client.mailbox.listAllByAccount(accountId)).map(
		(folder) => folder.mailboxId,
	);
	const claimed: MessageItem[] = [];
	const neededByCopy: MessageItem[] = [];
	let open = marked;
	while (open.length > 0) {
		const copies = await client.message.listUnsettledCopies(folderIds);
		const copyIds = new Set(copies.map((copy) => copy.messageId));
		const copiedTo = [...new Set(copies.map((copy) => copy.mailboxId))];
		const neededUids = new Set(
			open
				.filter(({ messageId }) =>
					copiedTo.some((id) =>
						copyIds.has(deriveCopyMessageId(messageId, id)),
					),
				)
				.map(({ uid }) => uid),
		);
		neededByCopy.push(...open.filter(({ uid }) => neededUids.has(uid)));
		const free = open.filter(({ uid }) => !neededUids.has(uid));
		const won = await client.message.claimForErase(mailboxId, free);
		claimed.push(...won);

		// A row can lose to a write that left its mark alone, such as the category
		// of its mail. Only such a row is tried again.
		const wonIds = new Set(won.map(({ messageId }) => messageId));
		const readAt = new Map(
			free
				.filter(({ messageId }) => !wonIds.has(messageId))
				.map((row) => [row.messageId, row.updatedAt]),
		);
		open = (await client.message.get([...readAt.keys()])).filter(
			(row) =>
				row.updatedAt !== readAt.get(row.messageId) &&
				row.status === MessageStatus.deleting &&
				(!awaitsOwnErase(row) || isBeingErased(row)),
		);
	}
	return { claimed, neededByCopy };
};
