import type { RowToRebuild } from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { likenessOf, type SightedMail } from "./mail-identity.js";

/**
 * Pure matching logic for the UIDVALIDITY cursor rebuild (issue #1272).
 *
 * UIDs are cursor positions on the server's axis. When UIDVALIDITY changes, the
 * axis is gone but the data isn't — this reconciles a fresh envelope-level
 * snapshot (UID, envelope, size and INTERNALDATE, no body fetch) against the
 * rows already stored for the mailbox, by what the mail is rather than by
 * position.
 */

/** One server message from the cheap envelope-only rebuild FETCH. */
export interface CursorRebuildSnapshot extends SightedMail {
	/** INTERNALDATE in epoch milliseconds. */
	internalDate: number;
}

export interface CursorRebuildMatchResult {
	/** Rows whose mail is certain, with the UID it has now. */
	matched: { messageId: string; uid: number; newUid: number }[];
	/** Server UIDs with no certain row — run through normal new-message sync. */
	newUids: number[];
	/** Rows one of the `newUids` could be; sync settles them by content. */
	inDoubt: RowToRebuild[];
	/** Rows no mail on the server could be — expunged (#1283). */
	gone: RowToRebuild[];
}

type Dated = CursorRebuildSnapshot | RowToRebuild;

const envelopeAndSizeOf = (mail: Dated): string =>
	JSON.stringify([
		likenessOf(mail),
		mail.fromEmail ?? "",
		mail.subject ?? "",
		mail.rfc822Size,
	]);

/**
 * What proves that a row and a mail are the same one, the strongest first. The
 * arrival time tells look-alikes apart. Without it, only a Message-ID proves
 * anything.
 */
const PROOFS: ((mail: Dated) => string | undefined)[] = [
	(mail) => JSON.stringify([envelopeAndSizeOf(mail), mail.internalDate]),
	(mail) =>
		isValidMessageId(mail.messageIdHeader)
			? envelopeAndSizeOf(mail)
			: undefined,
];

/**
 * Match a fresh server snapshot against the mailbox's existing rows. A proof
 * counts only when exactly one row and one mail share it; anything less stays in
 * doubt, because a row bound to another mail would later delete that mail.
 *
 * Pure and side-effect free: the caller is responsible for acting on the outcome.
 */
export const matchCursorRebuild = (
	serverSnapshots: CursorRebuildSnapshot[],
	existingRows: RowToRebuild[],
): CursorRebuildMatchResult => {
	const mails = new Set(serverSnapshots);
	const rows = new Set(existingRows);
	const matched: CursorRebuildMatchResult["matched"] = [];

	for (const proofOf of PROOFS) {
		const rowsByProof = Map.groupBy(rows, proofOf);
		for (const [proof, sameMails] of Map.groupBy(mails, proofOf)) {
			const sameRows = proof === undefined ? [] : rowsByProof.get(proof);
			if (sameMails.length !== 1 || sameRows?.length !== 1) continue;
			const [mail] = sameMails;
			const [row] = sameRows;
			mails.delete(mail);
			rows.delete(row);
			matched.push({
				messageId: row.messageId,
				uid: row.uid,
				newUid: mail.uid,
			});
		}
	}

	const unmatched = new Set([...mails].map(likenessOf));
	return {
		matched,
		newUids: [...mails].map((mail) => mail.uid),
		inDoubt: [...rows].filter((row) => unmatched.has(likenessOf(row))),
		gone: [...rows].filter((row) => !unmatched.has(likenessOf(row))),
	};
};
