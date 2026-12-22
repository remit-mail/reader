import type { IMailboxRepository } from "@remit/data-ports";
import {
	type IImapConnection,
	isNoSelect,
	type MailFinder,
} from "@remit/mailbox-service";

/**
 * Whether a mail that is not at its uid, or that has none, may still be in some
 * folder.
 *
 * It answers "moved or gone", never "moved here": a second copy of the mail
 * looks the same, so binding the row to a sighting is left to sync, which asks
 * the source folder first. A copy that another row stands for is not this mail.
 * Only a "no" from every folder makes the mail gone: a folder that cannot be
 * asked throws, and a mail that nothing can be recognised by may be anywhere.
 *
 * The folders are the ones the server lists now, not the ones Remit has rows
 * for: another client can have made the folder it moved the mail to.
 */
export const mayStillExist = async (
	deps: {
		connection: IImapConnection;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
		findMail: MailFinder;
	},
	accountId: string,
): Promise<boolean> => {
	const { connection, findMail } = deps;
	const known = await deps.mailboxService.listAllByAccount(accountId);
	for (const { fullPath, attributes } of await connection.listMailboxes()) {
		if (isNoSelect(attributes)) continue;
		const folder = known.find((row) => row.fullPath === fullPath);
		const search = await findMail(connection, folder ?? { fullPath });
		if (search.kind !== "Absent") return true;
	}
	return false;
};
