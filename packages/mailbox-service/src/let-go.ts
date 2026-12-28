import type { IMessageRepository, MailboxLease } from "@remit/data-ports";

const MAILS_PER_BATCH = 100;
const MAILS_PER_JOB = 1000;

/**
 * Lets go of Remit's own copy of mail in a folder: what came in before `before`, or
 * all of it. The mail server keeps the mail, and nothing here can reach it.
 *
 * The caller holds the lock of the folder, or a running round puts the copy back.
 * Mail that changed after `unchangedSince`, when its job began, stays for a later
 * round: an undo can run while the server still moves the mail, and only the row
 * says where that mail is then.
 * With `hasMore` it calls again from a new job.
 */
export const letGoOfMail = async (
	message: Pick<IMessageRepository, "letGo">,
	lease: MailboxLease,
	mailboxId: string,
	unchangedSince: number,
	before?: number,
): Promise<{ letGo: number; hasMore: boolean }> => {
	let letGo = 0;
	while (letGo < MAILS_PER_JOB) {
		await lease.renew();
		const went = await message.letGo(
			mailboxId,
			MAILS_PER_BATCH,
			unchangedSince,
			before,
		);
		if (went === 0) return { letGo, hasMore: false };
		letGo += went;
	}
	return { letGo, hasMore: true };
};
