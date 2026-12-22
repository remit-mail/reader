import type { IMessageRepository, MailboxItem } from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import {
	type ContentComparisonDeps,
	matchContent,
	storedHashOf,
} from "./identify-sightings.js";
import {
	couldBeSameMail,
	isSameEnvelopeAndSize,
	sightedMailOf,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

export type MailSearch =
	| { kind: "Found"; uid: number }
	/**
	 * The folder holds a mail with the Message-ID and Date of the one searched
	 * for, and other content: the server rewrote it, or it is another mail. It has
	 * no UID here, because nothing proves it and a row bound to it would later
	 * delete it. The row stays as well: no row goes over a hash that differs.
	 */
	| { kind: "Unclear" }
	/** The folder answered, and holds no such mail. */
	| { kind: "Absent" }
	/**
	 * The folder was never asked: the mail has no Message-ID and no body was
	 * ever stored, so nothing would recognise it. Its silence says nothing.
	 */
	| { kind: "Unsearchable" };

/** A folder to search, with the UIDVALIDITY its rows were stored under. */
export type SearchedFolder = Pick<
	MailboxItem,
	"mailboxId" | "fullPath" | "uidValidity"
>;

/** Asks a folder, on the connection given, which UID one stored mail has there. */
export type MailFinder = (
	connection: IImapConnection,
	folder: SearchedFolder,
) => Promise<MailSearch>;

export interface FindMailDeps extends ContentComparisonDeps {
	messageService: Pick<
		IMessageRepository,
		"listIdentityCandidates" | "listByUids" | "update"
	>;
}

/**
 * Finds a stored mail in a folder after the server moved or copied it without
 * saying which UID it got: by its Message-ID, or by its exact size when it has
 * none. Each hit is held against the row by envelope, and by content when that
 * leaves doubt. Read-only (EXAMINE, not SELECT) — a verification probe, never a
 * write.
 *
 * A UID that another row lists is another copy, and is never the answer. Of the
 * rest it answers the HIGHEST: uids ascend with arrival inside a UIDVALIDITY, so
 * a copy that has just landed outranks every copy of the same mail the folder
 * already held (issue #1122). Where nothing was delivered, the highest is simply
 * the newest copy that was there before, and a caller that has not ruled that
 * case out binds itself to that one.
 */
export const mailFinderFor =
	(
		deps: FindMailDeps,
		account: { accountConfigId: string; accountId: string },
		messageId: string,
	): MailFinder =>
	async (connection, { mailboxId, fullPath, uidValidity }) => {
		const [stored] = await deps.messageService.listIdentityCandidates(
			account.accountConfigId,
			account.accountId,
			[],
			[messageId],
		);
		if (stored?.sentDate === undefined) return { kind: "Unsearchable" };

		const { messageIdHeader } = stored;
		const named = isValidMessageId(messageIdHeader);
		const contentHash = named
			? stored.contentHash
			: await storedHashOf(deps, stored);
		if (!named && contentHash === undefined) return { kind: "Unsearchable" };
		const row = { ...stored, contentHash };

		const box = await connection.openBox(fullPath, true);
		const uids = await connection.search(
			named
				? [["HEADER", "Message-ID", messageIdHeader]]
				: [
						["LARGER", row.rfc822Size - 1],
						["SMALLER", row.rfc822Size + 1],
					],
		);
		const listed =
			box.uidvalidity === uidValidity && uids.length > 0
				? await deps.messageService.listByUids(mailboxId, uids)
				: [];
		const others = new Set(
			listed.flatMap((other) =>
				other.messageId === messageId ? [] : [other.uid],
			),
		);
		const unlisted = uids.filter((uid) => !others.has(uid));
		if (unlisted.length === 0) return { kind: "Absent" };

		const hits = await connection.fetchEnvelopeSnapshots(unlisted);
		if (hits.filter((hit) => hit.envelope).length < unlisted.length) {
			throw new Error(
				`FETCH returned no envelope for some of the mail found in ${fullPath}`,
			);
		}
		let unclear = false;
		for (const hit of hits.sort((a, b) => b.uid - a.uid)) {
			const mail = sightedMailOf(hit);
			if (!couldBeSameMail(mail, row)) continue;
			if (named && isSameEnvelopeAndSize(mail, row)) {
				return { kind: "Found", uid: hit.uid };
			}
			const match = await matchContent(deps, mail, [row], () =>
				connection.fetchMessageBody(hit.uid),
			);
			if (match.kind === "Same") return { kind: "Found", uid: hit.uid };
			if (named && match.kind === "Different") unclear = true;
		}
		return unclear ? { kind: "Unclear" } : { kind: "Absent" };
	};
