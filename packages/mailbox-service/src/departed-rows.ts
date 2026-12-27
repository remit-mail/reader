import type {
	IMessageRepository,
	RowPlacement,
	WhichPlacements,
} from "@remit/data-ports";
import { ENVELOPES_PER_FETCH, readMails } from "./find-mail.js";
import type { IImapConnection } from "./types.js";

/**
 * Some servers show only the newest mails of a folder, a large number of them. No
 * command can ask for the mail below those, and it still exists. A folder that
 * shows fewer than this is shown whole.
 */
export const MIN_CUT_OFF = 500;

const UIDS_PER_READ = 5000;

/**
 * The rows of a folder with a UID that the server doesn't list there, a part at a
 * time. {@link departedOf} says which of their mails have left.
 *
 * A row that a move or delete of our own is taking out of the folder is left to
 * that. In a large folder a mail below all that is shown may only be out of view,
 * so it is left out. So is a row for which a rebuild found no mail there: it has the
 * UID 0.
 */
export async function* unlistedRowsOf(
	listed: ReadonlySet<number>,
	messageService: Pick<IMessageRepository, "listUids" | "listActivePlacements">,
	mailboxId: string,
	which: WhichPlacements,
	/** Only the rows with one of these ids, while they still have the UID beside it. */
	among?: ReadonlyMap<string, number>,
): AsyncGenerator<RowPlacement[]> {
	const uidsAmong = among && new Set(among.values());
	let after = -1;
	if (listed.size >= MIN_CUT_OFF) {
		after = Number.POSITIVE_INFINITY;
		for (const uid of listed) after = Math.min(after, uid);
	}
	for (let more = true; more; ) {
		// A row that gets another UID between two parts is of a mail that has just
		// come, so it doesn't matter when neither part has it.
		const uids = await messageService.listUids(mailboxId, after, UIDS_PER_READ);
		after = uids.at(-1) ?? after;
		more = uids.length === UIDS_PER_READ;
		const unlisted = uids.filter(
			(uid) => !listed.has(uid) && (uidsAmong?.has(uid) ?? true),
		);
		if (unlisted.length === 0) continue;
		const rows = (
			await messageService.listActivePlacements(mailboxId, unlisted, which)
		).filter(({ messageId, uid }) => !among || among.get(messageId) === uid);
		for (let start = 0; start < rows.length; start += ENVELOPES_PER_FETCH) {
			yield rows.slice(start, start + ENVELOPES_PER_FETCH);
		}
	}
}

/**
 * Those of these rows whose mail has left the open folder. It says nothing about
 * where the mail is now, so it is never a reason to remove a row.
 *
 * A list of UIDs can miss a mail that the server still serves, so the UIDs it
 * doesn't have are asked for once more, after their rows were read: a row that is
 * written later can be of a mail that arrived after the server answered. A row
 * without a UID names no mail to ask for.
 */
export const departedOf = async (
	connection: Pick<IImapConnection, "search" | "fetchEnvelopeSnapshots">,
	rows: readonly RowPlacement[],
): Promise<RowPlacement[]> => {
	const served = new Set(
		(
			await readMails(
				connection,
				rows.map(({ uid }) => uid).filter((uid) => uid !== 0),
			)
		).map(({ uid }) => uid),
	);
	return rows.filter(({ uid }) => !served.has(uid));
};
