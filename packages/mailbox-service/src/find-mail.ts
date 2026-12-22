import type {
	IdentityCandidate,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { contentHashOf } from "./content-hash.js";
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

/**
 * A folder to search. One that Remit has a row for comes with that row's id and
 * the UIDVALIDITY its messages were stored under.
 */
export type SearchedFolder = Pick<MailboxItem, "fullPath"> &
	Partial<Pick<MailboxItem, "mailboxId" | "uidValidity">>;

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

interface AccountScope {
	accountConfigId: string;
	accountId: string;
}

/**
 * The stored mail, with what tells it from any other mail on the server. A mail
 * that has neither a Message-ID nor a stored body cannot be told from another.
 */
const recognisableMail = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): Promise<IdentityCandidate | undefined> => {
	const [stored] = await deps.messageService.listIdentityCandidates(
		account.accountConfigId,
		account.accountId,
		[],
		[messageId],
	);
	if (stored?.sentDate === undefined) return undefined;
	if (isValidMessageId(stored.messageIdHeader)) return stored;
	const contentHash = await storedHashOf(deps, stored);
	return contentHash === undefined ? undefined : { ...stored, contentHash };
};

/**
 * Whether the mail at this UID of the open folder is the stored one. The only
 * answer that allows an erase, because it is about one number and never about
 * the best match in a folder.
 *
 * An equal envelope and size prove it for a mail with a Message-ID. Anything
 * else needs equal content: mail from a template can share its sender, subject
 * and size with the mail next to it.
 */
export const isStoredMailAt = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
	connection: Pick<IImapConnection, "fetchMessages" | "fetchMessageBody">,
	uid: number,
): Promise<"Yes" | "No" | "Unrecognisable"> => {
	const row = await recognisableMail(deps, account, messageId);
	if (row === undefined) return "Unrecognisable";

	const [served] = await connection.fetchMessages([uid]);
	if (!served?.envelope) return "No";
	if (
		isValidMessageId(row.messageIdHeader) &&
		isSameEnvelopeAndSize(sightedMailOf(served), row)
	) {
		return "Yes";
	}
	const contentHash = await storedHashOf(deps, row);
	if (contentHash === undefined) return "No";
	const body = await connection.fetchMessageBody(uid);
	return body !== null && contentHashOf(body) === contentHash ? "Yes" : "No";
};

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
		account: AccountScope,
		messageId: string,
	): MailFinder =>
	async (connection, { mailboxId, fullPath, uidValidity }) => {
		const row = await recognisableMail(deps, account, messageId);
		if (row === undefined) return { kind: "Unsearchable" };
		const { messageIdHeader } = row;
		const named = isValidMessageId(messageIdHeader);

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
			mailboxId !== undefined &&
			box.uidvalidity === uidValidity &&
			uids.length > 0
				? (await deps.messageService.listByUids(mailboxId, uids)).filter(
						(other) => other.messageId !== messageId,
					)
				: [];
		// A row with another mail's envelope has a stale UID, and lists no copy.
		const copies =
			listed.length > 0
				? await deps.messageService.listIdentityCandidates(
						account.accountConfigId,
						account.accountId,
						[],
						listed.map((other) => other.messageId),
					)
				: [];
		const others = new Set(
			copies.flatMap((copy) =>
				isSameEnvelopeAndSize(copy, row) ? [copy.uid] : [],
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
