import { bareMessageId } from "@remit/data-ports/id";
import type { MailFacts, SightedMail } from "./mail-identity.js";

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

/**
 * ThreadMessage identity + every composite-key attribute ElectroDB needs to
 * run a conditional update against the row (see `buildThreadMessageMoveUpdate`
 * in `message-move.ts` for the same pattern on a normal move). Carried
 * alongside a {@link CursorRebuildRow} purely so a match can rewrite
 * ThreadMessage.uid together with Message.uid — matching itself never reads
 * these fields.
 */
export interface CursorRebuildThreadMessageRef {
	accountConfigId: string;
	threadMessageId: string;
	sentDate: number;
	mailboxId: string;
	isRead: boolean;
	isDeleted: boolean;
	hasStars: boolean;
	hasAttachment: boolean;
}

/** One existing row for the mailbox, as needed to match it against a snapshot. */
export interface CursorRebuildRow extends MailFacts {
	/** Our internal messageId (the Message row's primary key). */
	messageId: string;
	/** INTERNALDATE in epoch milliseconds. */
	internalDate: number;
	/** The row's currently-stored UID (on the old, invalid axis). */
	uid: number;
	/** Present when the caller wants a match to also rewrite ThreadMessage.uid. */
	threadMessage?: CursorRebuildThreadMessageRef;
}

export interface CursorRebuildMatch {
	messageId: string;
	oldUid: number;
	newUid: number;
	/** Carried through from the matched row so the caller can rewrite
	 * ThreadMessage.uid alongside Message.uid without a second lookup. */
	threadMessage?: CursorRebuildThreadMessageRef;
}

export interface CursorRebuildMatchResult {
	/** Rows matched to a server message under a different UID — rewrite in place. */
	matched: CursorRebuildMatch[];
	/** Server UIDs with no matching row — run through normal new-message sync. */
	newUids: number[];
	/** Rows with no matching server message — expunged; reconcile (#1283). */
	staleMessageIds: string[];
}

const pickClosestByInternalDate = (
	snapshot: CursorRebuildSnapshot,
	candidates: CursorRebuildRow[],
	consumed: Set<string>,
): CursorRebuildRow | undefined => {
	const available = candidates.filter((row) => !consumed.has(row.messageId));
	if (available.length === 0) return undefined;
	if (available.length === 1) return available[0];
	return available.reduce((best, row) =>
		Math.abs(row.internalDate - snapshot.internalDate) <
		Math.abs(best.internalDate - snapshot.internalDate)
			? row
			: best,
	);
};

type Dated = MailFacts & { internalDate: number };

const envelopeAndSizeKey = (mail: Dated): string =>
	JSON.stringify([
		bareMessageId(mail.messageIdHeader ?? ""),
		mail.sentDate,
		mail.fromEmail ?? "",
		mail.subject ?? "",
		mail.rfc822Size,
	]);

const messageIdOrArrivalKey = (mail: Dated): string =>
	JSON.stringify([
		bareMessageId(mail.messageIdHeader ?? "") || mail.internalDate,
	]);

/**
 * Match a fresh server snapshot against the mailbox's existing rows, on the
 * envelope and size first, so two mails that share a Message-ID each keep their
 * own row. The rest is matched on the Message-ID, or on the exact INTERNALDATE
 * for a mail without one. Among equals the closest INTERNALDATE wins.
 *
 * Pure and side-effect free: the caller is responsible for acting on the
 * three outcomes (rewrite / new-message sync / reconcile).
 */
export const matchCursorRebuild = (
	serverSnapshots: CursorRebuildSnapshot[],
	existingRows: CursorRebuildRow[],
): CursorRebuildMatchResult => {
	const consumed = new Set<string>();
	const rowByUid = new Map<number, CursorRebuildRow>();

	for (const keyOf of [envelopeAndSizeKey, messageIdOrArrivalKey]) {
		const rowsByKey = new Map<string, CursorRebuildRow[]>();
		for (const row of existingRows) {
			if (consumed.has(row.messageId)) continue;
			const key = keyOf(row);
			const rows = rowsByKey.get(key);
			if (rows) rows.push(row);
			else rowsByKey.set(key, [row]);
		}
		for (const snapshot of serverSnapshots) {
			if (rowByUid.has(snapshot.uid)) continue;
			const row = pickClosestByInternalDate(
				snapshot,
				rowsByKey.get(keyOf(snapshot)) ?? [],
				consumed,
			);
			if (!row) continue;
			consumed.add(row.messageId);
			rowByUid.set(snapshot.uid, row);
		}
	}

	return {
		matched: [...rowByUid].flatMap(([newUid, row]) =>
			row.uid === newUid
				? []
				: [
						{
							messageId: row.messageId,
							oldUid: row.uid,
							newUid,
							...(row.threadMessage
								? { threadMessage: row.threadMessage }
								: {}),
						},
					],
		),
		newUids: serverSnapshots
			.map((snapshot) => snapshot.uid)
			.filter((uid) => !rowByUid.has(uid)),
		staleMessageIds: existingRows
			.map((row) => row.messageId)
			.filter((messageId) => !consumed.has(messageId)),
	};
};
