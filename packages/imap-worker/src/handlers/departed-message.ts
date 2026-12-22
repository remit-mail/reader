import type { IMailboxRepository, IMessageRepository } from "@remit/data-ports";
import {
	carriesForeignUid,
	type IImapConnection,
} from "@remit/mailbox-service";

/**
 * Whether a message that is no longer at its uid may still be in some folder.
 *
 * It answers "moved or gone", never "moved here": a second copy of the mail
 * looks the same, so binding the row to a sighting is left to sync, which asks
 * the source folder first. A copy that another row stands for is not this
 * message. A folder that cannot be asked throws, because only a "no" from every
 * folder makes the message gone.
 */
export const mayStillExist = async (
	deps: {
		connection: Pick<IImapConnection, "openBox" | "search">;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
		messageService: Pick<IMessageRepository, "listAllByMailbox">;
	},
	accountId: string,
	messageIdHeader: string,
): Promise<boolean> => {
	for (const mailbox of await deps.mailboxService.listAllByAccount(accountId)) {
		const box = await deps.connection.openBox(mailbox.fullPath, true);
		const uids = await deps.connection.search([
			["HEADER", "Message-ID", messageIdHeader],
		]);
		if (uids.length === 0) continue;
		if (box.uidvalidity !== mailbox.uidValidity) return true;

		const rows = await deps.messageService.listAllByMailbox(mailbox.mailboxId);
		const listed = new Set(
			rows.filter((row) => !carriesForeignUid(row)).map((row) => row.uid),
		);
		if (uids.some((uid) => !listed.has(uid))) return true;
	}
	return false;
};
