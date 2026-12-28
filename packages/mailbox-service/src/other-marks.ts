import type {
	IMessageRepository,
	MailboxItem,
	ShownMarks,
} from "@remit/data-ports";
import { listSince } from "./sync-limit.js";
import type { IImapConnection } from "./types.js";

const UIDS_PER_LOOKUP = 1000;

/** The UIDs that only one of the two has. */
const onlyInOne = (
	a: ReadonlySet<number>,
	b: ReadonlySet<number>,
): number[] => [
	...[...a].filter((uid) => !b.has(uid)),
	...[...b].filter((uid) => !a.has(uid)),
];

/**
 * The mails of a folder whose read or star mark is another one on the server than in
 * the list, newest first and at most `limit`. A server without a change counter doesn't
 * say what changed, so this compares its unread and its starred mails with those of the
 * list. What it reads grows with those, and not with the folder.
 *
 * The folder stays open. A mail with a change that still waits comes too.
 *
 * @param starred - The UIDs in this folder that the list shows with a star
 * @param from - From when on the account reads its mail
 */
export const findOtherMarks = async (
	connection: Pick<IImapConnection, "openBox" | "search">,
	messageService: Pick<IMessageRepository, "listUnreadUids" | "listShownMarks">,
	accountConfigId: string,
	{
		mailboxId,
		fullPath,
		uidValidity,
	}: Pick<MailboxItem, "mailboxId" | "fullPath" | "uidValidity">,
	starred: ReadonlySet<number>,
	from: number | undefined,
	limit: number,
): Promise<ShownMarks[]> => {
	// A session that had the folder open can still answer with old marks.
	const box = await connection.openBox(fullPath, true, true);
	if (box.uidvalidity !== uidValidity) return [];
	const since = from === undefined ? [] : [["SINCE", listSince(from)]];
	const unreadThere = new Set(await connection.search(["UNSEEN", ...since]));
	const starredThere = new Set(await connection.search(["FLAGGED", ...since]));
	const unread = new Set(
		await messageService.listUnreadUids(accountConfigId, mailboxId),
	);

	const uids = [
		...new Set([
			...onlyInOne(unreadThere, unread),
			...onlyInOne(starredThere, starred),
		]),
	].sort((a, b) => b - a);
	const found: ShownMarks[] = [];
	for (
		let start = 0;
		start < uids.length && found.length < limit;
		start += UIDS_PER_LOOKUP
	) {
		// The server also has mail that Remit doesn't list here, and a person can have
		// changed a mark meanwhile.
		const rows = await messageService.listShownMarks(
			mailboxId,
			uids.slice(start, start + UIDS_PER_LOOKUP),
		);
		found.push(
			...rows
				.filter(
					({ uid, isRead, hasStars }) =>
						isRead === unreadThere.has(uid) ||
						hasStars !== starredThere.has(uid),
				)
				.sort((a, b) => b.uid - a.uid),
		);
	}
	return found.slice(0, limit);
};
