import type { IMessageRepository, RowPlacement } from "@remit/data-ports";
import { readMails } from "./find-mail.js";
import type { IImapConnection } from "./types.js";

/**
 * Some servers show only the newest mails of a folder, a large number of them. No
 * command can ask for the mail below those, and it still exists. A folder that
 * shows fewer than this is shown whole.
 */
export const MIN_CUT_OFF = 500;

const ROWS_PER_READ = 5000;

export interface UnlistedRowsOptions {
	/** The mail that a person moved or deleted. */
	asked?: Pick<RowPlacement, "uid">;
	/** Only these rows, and only while they still have the same UID. */
	among?: readonly Pick<RowPlacement, "messageId" | "uid">[];
	/** `Settled` leaves out the rows that were given back (`isGivenBack`). */
	which: "All" | "Settled";
}

/**
 * The rows of the open folder with a UID that the server doesn't list there.
 * {@link departedOf} says which of their mails have left.
 *
 * A row that a move or delete of our own is taking out of the folder is left to
 * that.
 *
 * In a large folder a mail below all that is shown may only be out of view, so it
 * is left out, unless it is `asked`, the mail that a person moved or deleted. So is
 * a row for which a rebuild found no mail there: it has the UID 0.
 */
export const unlistedRowsOf = async (
	connection: Pick<IImapConnection, "search">,
	messageService: Pick<IMessageRepository, "listUids" | "listActivePlacements">,
	mailboxId: string,
	{ asked, among, which }: UnlistedRowsOptions,
): Promise<RowPlacement[]> => {
	const listed = new Set(await connection.search(["ALL"]));
	let shownFrom = 0;
	if (listed.size >= MIN_CUT_OFF) {
		shownFrom = Number.POSITIVE_INFINITY;
		for (const uid of listed) shownFrom = Math.min(shownFrom, uid);
	}
	const wanted = among && new Set(among.map(({ uid }) => uid));
	const wantedAt =
		among && new Map(among.map(({ messageId, uid }) => [messageId, uid]));
	const unlisted = (await messageService.listUids(mailboxId)).filter(
		(uid) =>
			!listed.has(uid) &&
			(uid >= shownFrom || (uid > 0 && uid === asked?.uid)) &&
			(!wanted || wanted.has(uid)),
	);
	const uids = [...new Set(unlisted)];
	const rows: RowPlacement[] = [];
	for (let start = 0; start < uids.length; start += ROWS_PER_READ) {
		const some = uids.slice(start, start + ROWS_PER_READ);
		for (const row of await messageService.listActivePlacements(
			mailboxId,
			some,
			which,
		)) {
			if (!wantedAt || wantedAt.get(row.messageId) === row.uid) rows.push(row);
		}
	}
	return rows;
};

/**
 * Those of these rows whose mail has left the open folder. It says nothing about
 * where the mail is now, so it is never a reason to remove a row.
 *
 * A list of UIDs can miss a mail that the server still serves, so the UIDs it
 * doesn't have are asked for once more, after their rows were read: a row that is
 * written later can be of a mail that arrived after the server answered.
 */
export const departedOf = async (
	connection: Pick<IImapConnection, "search" | "fetchEnvelopeSnapshots">,
	rows: readonly RowPlacement[],
): Promise<RowPlacement[]> => {
	const served = new Set(
		(
			await readMails(
				connection,
				rows.map(({ uid }) => uid).filter((uid) => uid > 0),
			)
		).map(({ uid }) => uid),
	);
	return rows.filter(({ uid }) => !served.has(uid));
};
