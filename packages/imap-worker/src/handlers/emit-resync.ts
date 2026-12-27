import type { SyncMessagesEvent } from "../events.js";

type EmitSyncMessages = (
	event: Omit<SyncMessagesEvent, "eventId" | "timestamp">,
) => Promise<unknown>;

/**
 * Reads both folders of a move again. Counts are what the server says, and are
 * never changed locally.
 *
 * The destination goes first: when the mail did arrive there, its row follows it
 * before the round of the source misses it.
 */
export const emitMoveResync = async (
	emit: EmitSyncMessages,
	params: {
		accountId: string;
		sourceMailboxId: string;
		destinationMailboxId: string;
	},
): Promise<void> => {
	const { accountId, sourceMailboxId, destinationMailboxId } = params;
	for (const mailboxId of [destinationMailboxId, sourceMailboxId]) {
		await emit({ type: "SYNC_MESSAGES", accountId, mailboxId });
	}
};

/**
 * The same for one folder.
 */
export const emitMailboxResync = async (
	emit: EmitSyncMessages,
	params: { accountId: string; mailboxId: string },
): Promise<void> => {
	await emit({ type: "SYNC_MESSAGES", ...params });
};
