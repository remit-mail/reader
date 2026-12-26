import type { RemitClient } from "@remit/backend/client";
import type { MessageItem } from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { isBeingErased, sourcesOfWaitingCopies } from "@remit/mailbox-service";

/**
 * A move out that gave up leaves the folder as the row's last source, and that mail
 * stays: the person wanted it elsewhere.
 */
export const isMoveGivenUp = (row: MessageItem, mailboxId: string): boolean =>
	row.status === MessageStatus.active && row.originalMailboxId === mailboxId;

/**
 * The row, marked so that no move and no copy starts from it, or nothing when
 * the person took its mail out of the folder.
 */
export const holdAgainstMoves = async (
	message: Pick<RemitClient["message"], "transitionPlacement">,
	row: MessageItem,
	mailboxId: string,
): Promise<MessageItem | undefined> => {
	if (row.mailboxId !== mailboxId) return undefined;
	if (row.status !== MessageStatus.active) return row;
	if (isMoveGivenUp(row, mailboxId)) return undefined;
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

/** What is left after this many tries stays unclaimed. */
const MAX_CLAIM_TRIES = 10;

/**
 * Claim the mails of these marked rows, right before the erase, and answer with
 * every row of the mails it claimed. The answer is the only permission to erase
 * (imap-mutations R3).
 *
 * The waiting copies are read after the marks. No copy starts from a marked row,
 * and the claim takes only rows that nobody wrote to since they were read, so no
 * copy can be missing from that read.
 *
 * A mail can lose to a write that left its marks alone, such as its category. It
 * is tried again with all its rows, while each has the mark and the UID it came
 * with.
 */
export const claimForErase = async (
	message: RemitClient["message"],
	accountId: string,
	mailboxId: string,
	marked: readonly MessageItem[],
): Promise<MessageItem[]> => {
	const claimed: MessageItem[] = [];
	const markOf = new Map(marked.map((row) => [row.messageId, row]));
	const isStillMarked = (row: MessageItem): boolean => {
		const mark = markOf.get(row.messageId);
		return (
			row.status === MessageStatus.deleting &&
			row.mailboxId === mark?.mailboxId &&
			row.uid === mark.uid &&
			(row.abandonedMutation === mark.abandonedMutation || isBeingErased(row))
		);
	};
	let open = marked;
	for (let tries = 0; open.length > 0 && tries < MAX_CLAIM_TRIES; tries += 1) {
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

		const wonUids = new Set(won.map(({ uid }) => uid));
		const lost = free.filter(({ uid }) => !wonUids.has(uid));
		const readAt = new Map(
			lost.map((row) => [row.messageId, row.updatedAt] as const),
		);
		const now = await message.get([...readAt.keys()]);
		const changedUids = new Set(
			now
				.filter((row) => row.updatedAt !== readAt.get(row.messageId))
				.map(({ uid }) => uid),
		);
		open = now.filter((row) => isStillMarked(row) && changedUids.has(row.uid));
	}
	return claimed;
};
