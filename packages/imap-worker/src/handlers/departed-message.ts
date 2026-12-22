import type { IMailboxRepository, IMessageRepository } from "@remit/data-ports";
import { deriveCopyMessageId, deriveMessageId } from "@remit/data-ports/id";
import {
	carriesForeignUid,
	type IImapConnection,
} from "@remit/mailbox-service";

/**
 * Whether a message that is no longer at its uid may still be in some folder.
 *
 * It answers "moved or gone", never "moved here": a second copy of the mail
 * looks the same, so binding the row to a sighting is left to sync, which asks
 * the source folder first. A copy that another row of this mail stands for is
 * not this message. A folder that cannot be asked throws, because only a "no"
 * from every folder makes the message gone.
 */
export const mayStillExist = async (
	deps: {
		connection: Pick<IImapConnection, "openBox" | "search">;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
		messageService: Pick<IMessageRepository, "get">;
	},
	accountId: string,
	messageId: string,
	messageIdHeader: string,
): Promise<boolean> => {
	const canonicalId = deriveMessageId(accountId, messageIdHeader);
	for (const mailbox of await deps.mailboxService.listAllByAccount(accountId)) {
		const { mailboxId } = mailbox;
		const box = await deps.connection.openBox(mailbox.fullPath, true);
		const uids = await deps.connection.search([
			["HEADER", "Message-ID", messageIdHeader],
		]);
		if (uids.length === 0) continue;
		if (box.uidvalidity !== mailbox.uidValidity) return true;

		const rows = await deps.messageService.get([
			canonicalId,
			deriveCopyMessageId(canonicalId, mailboxId),
		]);
		const listed = rows
			.filter(
				(row) =>
					row.messageId !== messageId &&
					row.mailboxId === mailboxId &&
					!carriesForeignUid(row),
			)
			.map((row) => row.uid);
		if (uids.some((uid) => !listed.includes(uid))) return true;
	}
	return false;
};
