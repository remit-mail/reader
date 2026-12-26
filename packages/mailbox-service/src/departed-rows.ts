import type { IMessageRepository, MessageItem } from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import { readMails } from "./find-mail.js";
import type { IImapConnection } from "./types.js";

/**
 * Some servers show only the newest mails of a folder, a large number of them. No
 * command can ask for the mail below those, and it still exists. A folder that
 * shows fewer than this is shown whole.
 */
export const MIN_CUT_OFF = 500;

/**
 * The rows of the open folder whose mail has left it. It says nothing about
 * where the mail is now, so it is never a reason to remove a row.
 *
 * A row that a move or delete of our own is taking out of the folder is left to
 * that. A list of UIDs can miss a mail that the server still serves, so the UIDs
 * it doesn't have are asked for once more, after their rows were read: a row that
 * is written later can be of a mail that arrived after the server answered.
 *
 * In a large folder a mail below all that is shown may only be out of view, so it
 * is left out, unless it is `asked`, the mail that a person moved or deleted. So is
 * a row for which a rebuild found no mail there: it has the UID 0.
 */
export const departedRowsOf = async (
	connection: Pick<IImapConnection, "search" | "fetchEnvelopeSnapshots">,
	messageService: Pick<IMessageRepository, "listUids" | "listByUids">,
	mailboxId: string,
	asked?: MessageItem,
): Promise<MessageItem[]> => {
	const listed = new Set(await connection.search(["ALL"]));
	let shownFrom = 0;
	if (listed.size >= MIN_CUT_OFF) {
		shownFrom = Number.POSITIVE_INFINITY;
		for (const uid of listed) shownFrom = Math.min(shownFrom, uid);
	}
	const unlisted = (await messageService.listUids(mailboxId)).filter(
		(uid) =>
			!listed.has(uid) && (uid >= shownFrom || (uid > 0 && uid === asked?.uid)),
	);
	if (unlisted.length === 0) return [];
	const rows = (await messageService.listByUids(mailboxId, unlisted)).filter(
		({ status }) => status === MessageStatus.active,
	);
	const uids = rows.map(({ uid }) => uid);
	const served = new Set(
		(
			await readMails(
				connection,
				uids.filter((uid) => uid > 0),
			)
		).map(({ uid }) => uid),
	);
	return rows.filter(({ uid }) => !served.has(uid));
};
