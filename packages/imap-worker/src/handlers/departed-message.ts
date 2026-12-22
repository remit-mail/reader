import type { IMailboxRepository, IMessageRepository } from "@remit/data-ports";
import { deriveCopyMessageId, deriveMessageId } from "@remit/data-ports/id";
import {
	carriesForeignUid,
	type IImapConnection,
	isNoSelect,
} from "@remit/mailbox-service";

/**
 * Whether a message that is no longer at its uid may still be in some folder.
 *
 * It answers "moved or gone", never "moved here": a second copy of the mail
 * looks the same, so binding the row to a sighting is left to sync, which asks
 * the source folder first. A copy that another row of this mail stands for is
 * not this message. A folder that cannot be asked throws, because only a "no"
 * from every folder makes the message gone.
 *
 * The folders are the ones the server lists now, not the ones Remit has rows
 * for: another client can have made the folder it moved the mail to.
 */
export const mayStillExist = async (
	deps: {
		connection: Pick<IImapConnection, "listMailboxes" | "openBox" | "search">;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
		messageService: Pick<IMessageRepository, "get">;
	},
	accountId: string,
	messageId: string,
	messageIdHeader: string,
): Promise<boolean> => {
	const canonicalId = deriveMessageId(accountId, messageIdHeader);
	const known = await deps.mailboxService.listAllByAccount(accountId);
	for (const {
		fullPath,
		attributes,
	} of await deps.connection.listMailboxes()) {
		if (isNoSelect(attributes)) continue;
		const box = await deps.connection.openBox(fullPath, true);
		const uids = await deps.connection.search([
			["HEADER", "Message-ID", messageIdHeader],
		]);
		if (uids.length === 0) continue;
		const mailbox = known.find((row) => row.fullPath === fullPath);
		if (box.uidvalidity !== mailbox?.uidValidity) return true;

		const { mailboxId } = mailbox;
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
