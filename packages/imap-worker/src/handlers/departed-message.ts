import type { IMailboxRepository } from "@remit/data-ports";
import {
	type FlatMailboxInfo,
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
 *
 * The folders are asked one after the other, so a mail can move from one that is
 * still to be asked to one that has already answered. Every answer is then
 * "no", and the mail is still there. Adding a mail to a folder always changes
 * the folder's UIDNEXT (RFC 9051 2.3.1.1), so the "no" counts only when no
 * folder got any mail between its answer and the end of the search.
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
	const before = new Map<string, string>();
	for (const { fullPath } of await selectableFolders(connection)) {
		const arrivals = await arrivalsOf(connection, fullPath);
		if (arrivals === undefined) return true;
		before.set(fullPath, arrivals);
		const folder = known.find((row) => row.fullPath === fullPath);
		const search = await findMail(connection, folder ?? { fullPath });
		if (search.kind !== "Absent") return true;
	}
	const after = await selectableFolders(connection);
	if (after.length !== before.size) return true;
	for (const { fullPath } of after) {
		const arrivals = await arrivalsOf(connection, fullPath);
		if (arrivals === undefined || arrivals !== before.get(fullPath)) {
			return true;
		}
	}
	return false;
};

const selectableFolders = async (
	connection: IImapConnection,
): Promise<FlatMailboxInfo[]> =>
	(await connection.listMailboxes()).filter(
		({ attributes }) => !isNoSelect(attributes),
	);

/**
 * What changes when a mail arrives in the folder; none when the server does not
 * say. Selected again even when it is open, because an open session need not
 * have heard of a mail that arrived.
 */
const arrivalsOf = async (
	connection: IImapConnection,
	fullPath: string,
): Promise<string | undefined> => {
	const { uidvalidity, uidnext } = await connection.openBox(
		fullPath,
		true,
		true,
	);
	return uidvalidity && uidnext ? `${uidvalidity}:${uidnext}` : undefined;
};
