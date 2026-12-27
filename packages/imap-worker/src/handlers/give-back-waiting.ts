import type { RemitClient } from "@remit/backend/client";
import type { AccountItem } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import { restoreSourcePlacement, uidMailboxIdOf } from "@remit/mailbox-service";
import { tellChangeUndone } from "../change-undone.js";

/**
 * Gives back the mail that a move, a delete or a filing was still to take out of a
 * folder that the mail server no longer has. A job that is over, because the
 * account had to sign in or the server gave no answer, doesn't come back for it,
 * and the row of the folder is what leads to it. That the folder is gone also
 * answers an erase that began.
 *
 * It reconciles (imap-mutations R2). A sync finds the row by its mail, wherever
 * that is now, and a job that still comes finds the row given back.
 */
export const giveBackMailWaitingIn = async (
	client: Pick<
		RemitClient,
		"accountSetting" | "mailboxSpecialUse" | "message" | "placementMove"
	>,
	log: Logger,
	account: AccountItem,
	mailboxId: string,
): Promise<void> => {
	const { accountId } = account;
	const waiting = (
		await client.message.listStrandedPlacements([mailboxId], Date.now() + 1)
	).filter((row) => uidMailboxIdOf(row) === mailboxId);
	if (waiting.length === 0) return;

	const trash = trashMailboxAt(
		await client.mailboxSpecialUse.resolveTrashRole(accountId),
		"resolved",
	);
	const moveInto = (destinationMailboxId: string) =>
		trash.allowed && trash.mailbox.mailboxId === destinationMailboxId
			? MessageMutation.delete
			: MessageMutation.move;

	for (const row of waiting) {
		const { messageId, uid, status } = row;
		const marker = await client.placementMove.find(messageId);
		const isFiling = marker?.destinationMailboxId === row.mailboxId;
		// Nobody asked for a filing, so its mail is like any other mail of the folder.
		const outcome = await restoreSourcePlacement(
			{ messageService: client.message },
			{
				messageId,
				sourceMailboxId: mailboxId,
				uid,
				syncStatus: isFiling
					? MessageSyncStatus.synced
					: MessageSyncStatus.abandoned,
				abandonedMutation:
					status === MessageStatus.deleting
						? row.abandonedMutation
						: isFiling
							? MessageMutation.none
							: moveInto(row.mailboxId),
				expected: { status, mailboxId: row.mailboxId, uid },
			},
		);
		if (isFiling && outcome === "restored")
			await client.placementMove.delete(messageId);
		log.warn(
			{
				metric: "change_source_gone",
				accountId,
				messageId,
				mailboxId,
				status,
				outcome,
			},
			"The mail server no longer has the folder of a waiting move or delete; the row was handed back",
		);
	}
	await tellChangeUndone(client, account);
};
