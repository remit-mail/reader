import type { IImapConnection } from "./types.js";

/**
 * Whether a UID is confirmed gone from the currently open mailbox.
 *
 * A FETCH that yields no row is not proof of absence. imapflow drops rows on
 * back-to-back FETCHes (#408) — the same client glitch #100 had to stop
 * reading as authoritative on the sync path — so a transient blip returns an
 * empty result for a message that is still on the server. Anything that
 * deletes local rows on that reading destroys live mail.
 *
 * Absence is therefore confirmed with a UID SEARCH, which the server answers
 * with a plain UID set rather than a stream of message rows, and which
 * `placement-move-push.ts` already uses as its verification probe. Only a
 * SEARCH that does not list the UID counts as gone; an empty FETCH the SEARCH
 * contradicts leaves the message present, and the caller treats it as such.
 *
 * The absence verdict rests on an empty SEARCH meaning the server matched
 * nothing, so `IImapConnection.search` must throw when a SEARCH fails rather
 * than answer `[]` — an implementation that reports failure as an empty array
 * hands this function a deletion authority it cannot tell apart from a genuine
 * miss.
 *
 * UID 0 is no UID: a cursor rebuild leaves it on a row when nothing proves which
 * mail is its own. The server was not asked about that mail, so it is not gone.
 */
export const isMessageGoneFromOpenMailbox = async (
	connection: Pick<IImapConnection, "fetchMessages" | "search">,
	uid: number,
): Promise<boolean> => {
	if (uid === 0) return false;

	const found = await connection.fetchMessages([uid]);
	if (found.length > 0) {
		return false;
	}

	const matched = await connection.search([["UID", String(uid)]]);
	return !matched.includes(uid);
};
