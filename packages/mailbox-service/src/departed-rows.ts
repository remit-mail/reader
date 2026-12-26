import type { IMessageRepository, MessageItem } from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import { readMails } from "./find-mail.js";
import type { IImapConnection } from "./types.js";

/**
 * The rows of the open folder whose mail has left it. It says nothing about
 * where the mail is now, so it is never a reason to remove a row.
 *
 * A row that a move or delete of our own is taking out of the folder is left to
 * that. A list of UIDs can miss a mail that the server still serves, so the UIDs
 * it doesn't have are asked for once more.
 */
export const departedRowsOf = async (
	connection: Pick<IImapConnection, "search" | "fetchEnvelopeSnapshots">,
	messageService: Pick<IMessageRepository, "listUids" | "listByUids">,
	mailboxId: string,
): Promise<MessageItem[]> => {
	const listed = new Set(await connection.search(["ALL"]));
	const unlisted = (await messageService.listUids(mailboxId)).filter(
		(uid) => !listed.has(uid),
	);
	if (unlisted.length === 0) return [];
	const served = new Set(
		(await readMails(connection, unlisted)).map(({ uid }) => uid),
	);
	const rows = await messageService.listByUids(
		mailboxId,
		unlisted.filter((uid) => !served.has(uid)),
	);
	return rows.filter(({ status }) => status === MessageStatus.active);
};
