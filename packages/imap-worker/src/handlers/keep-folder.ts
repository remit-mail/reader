import type { IMailboxRepository } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";

/**
 * Ends a delete that waits for this folder, because a move or copy of mail out of it
 * was not made. The person counted on that one, and the mail in the folder can be the
 * only one left (folder-rename-and-delete D13).
 *
 * It comes before the write that says the mail is no longer on its way. Until then
 * that mail holds the folder, so a delete that runs at the same time finds the one or
 * the other, and any delete it ends here would have been kept as well. So it doesn't
 * compare the time of the delete (D10).
 */
export const keepFolder = async (
	mailboxService: Pick<IMailboxRepository, "transition">,
	accountId: string,
	mailboxId: string,
): Promise<void> => {
	await mailboxService.transition(accountId, mailboxId, {
		from: [MailboxSyncStatus.deleting],
		to: MailboxSyncStatus.failed,
		set: {
			syncFailureReason:
				"A move or copy of mail out of this folder could not be made, so the folder was not deleted",
		},
	});
};
