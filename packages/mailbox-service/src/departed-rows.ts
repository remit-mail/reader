import type {
	IMessageRepository,
	RowPlacement,
	WhichPlacements,
} from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import { ENVELOPES_PER_FETCH, readMails } from "./find-mail.js";
import { uidMailboxIdOf } from "./placement-settled.js";
import type { IImapConnection } from "./types.js";

/**
 * Some servers show only the newest mails of a folder, a large number of them. No
 * command can ask for the mail below those, and it still exists. A folder that
 * shows fewer than this is shown whole.
 */
export const MIN_CUT_OFF = 500;

const UIDS_PER_READ = 5000;

/** Below the lowest UID that a large folder shows, a mail may only be out of view. */
const lowestShown = (listed: ReadonlySet<number>): number => {
	if (listed.size < MIN_CUT_OFF) return 0;
	let lowest = Number.POSITIVE_INFINITY;
	for (const uid of listed) lowest = Math.min(lowest, uid);
	return lowest;
};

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
): AsyncGenerator<RowPlacement[]> {
	let after = lowestShown(listed);
	// Any number of rows can have no UID.
	for (let more = after === 0, last: RowPlacement | undefined; more; ) {
		const rows = await messageService.listActivePlacements(
			mailboxId,
			[0],
			which,
			{ after: last?.messageId, limit: ENVELOPES_PER_FETCH },
		);
		if (rows.length > 0) yield rows;
		last = rows.at(-1);
		more = rows.length === ENVELOPES_PER_FETCH;
	}
	for (let more = true; more; ) {
		// A row that gets another UID between two parts is of a mail that has just
		// come, so it doesn't matter when neither part has it.
		const uids = await messageService.listUids(mailboxId, after, UIDS_PER_READ);
		after = uids.at(-1) ?? after;
		more = uids.length === UIDS_PER_READ;
		const unlisted = uids.filter((uid) => !listed.has(uid));
		if (unlisted.length === 0) continue;
		const rows = await messageService.listActivePlacements(
			mailboxId,
			unlisted,
			which,
		);
		for (let start = 0; start < rows.length; start += ENVELOPES_PER_FETCH) {
			yield rows.slice(start, start + ENVELOPES_PER_FETCH);
		}
	}
}

/**
 * The rows with one of these ids that {@link unlistedRowsOf} would still give,
 * while they have the UID beside it, also when a search gave up on them.
 */
export const stillUnlistedOf = async (
	listed: ReadonlySet<number>,
	messageService: Pick<IMessageRepository, "get">,
	mailboxId: string,
	uidOf: ReadonlyMap<string, number>,
): Promise<RowPlacement[]> => {
	const from = lowestShown(listed);
	return (await messageService.get([...uidOf.keys()])).filter(
		(row) =>
			row.status === MessageStatus.active &&
			uidMailboxIdOf(row) === mailboxId &&
			row.uid === uidOf.get(row.messageId) &&
			row.uid >= from &&
			!listed.has(row.uid),
	);
};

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
