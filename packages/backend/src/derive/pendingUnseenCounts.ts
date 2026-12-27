import type { MailboxItem } from "@remit/data-ports";

/** The part of a waiting `\\Seen` change that this needs. */
export interface PendingUnseenFlagPush {
	mailboxId: string;
	operation: "add" | "remove";
}

/**
 * The folders with their `unseenCount` as it is once the waiting `\\Seen` changes
 * (issue #1273) are on the server. A prediction for one answer: the stored count is
 * what the server said (epic #1281 invariant 4).
 */
export const withPendingUnseenCounts = (
	mailboxes: readonly MailboxItem[],
	pushes: readonly PendingUnseenFlagPush[],
): MailboxItem[] => {
	const change = new Map<string, number>();
	for (const { mailboxId, operation } of pushes) {
		change.set(
			mailboxId,
			(change.get(mailboxId) ?? 0) + (operation === "add" ? -1 : 1),
		);
	}
	return mailboxes.map((mailbox) => ({
		...mailbox,
		unseenCount: Math.max(
			0,
			mailbox.unseenCount + (change.get(mailbox.mailboxId) ?? 0),
		),
	}));
};
