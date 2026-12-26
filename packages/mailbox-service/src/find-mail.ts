import type {
	IdentityCandidate,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { contentHashOf } from "./content-hash.js";
import {
	type ContentComparisonDeps,
	isTooLargeToCompare,
	matchContent,
	storedHashOf,
} from "./identify-sightings.js";
import {
	couldBeSameMail,
	isSameEnvelopeAndSize,
	type SightedMail,
	sightedMailOf,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

export type MailSearch =
	| { kind: "Found"; uid: number }
	/**
	 * The folder may hold the mail. Either it holds one that looks the same and has
	 * other content, or is too large to compare. Or the mail has no Message-ID that
	 * every server finds as it is written, so finding none says nothing. There is no
	 * UID here, because nothing proves it and a row bound to it would later delete
	 * that mail. The row stays as well.
	 */
	| { kind: "Unclear" }
	/**
	 * The folder answered, and holds no such mail: every mail with the Message-ID of
	 * the one searched for was looked at. `hasCopy` when another row lists one of them.
	 */
	| { kind: "Absent"; hasCopy?: true }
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

const storedRowOf = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): Promise<(IdentityCandidate & { sentDate: number }) | undefined> => {
	const [stored] = await deps.messageService.listIdentityCandidates(
		account.accountConfigId,
		account.accountId,
		[],
		[messageId],
	);
	const { sentDate } = stored ?? {};
	return sentDate === undefined ? undefined : { ...stored, sentDate };
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A search by arrival day can match thousands of mails, and Dovecot refuses a
 * FETCH that names 15,000 of them.
 */
const ENVELOPES_PER_FETCH = 500;

/**
 * Whether a server can find this text as it stands in a header. It may decode the
 * header before it searches: join folded lines, change the spaces, and read encoded
 * words and other character sets. One plain word stays the same through all of that.
 */
const isPlainWord = (text: string): boolean =>
	/^[\x21-\x7e]+$/.test(text) && !text.includes("=?");

/**
 * The mails of the open folder that can be this one: those with its Message-ID,
 * or, without one, those that arrived around the day it did. Never by size,
 * because a server may add a header when it files the mail.
 *
 * IMAP compares whole days in a time zone of its own, so a day on either side is
 * asked for.
 */
const searchLikely = async (
	connection: Pick<IImapConnection, "search">,
	row: IdentityCandidate,
): Promise<number[]> => {
	if (isValidMessageId(row.messageIdHeader)) {
		return connection.search([["HEADER", "Message-ID", row.messageIdHeader]]);
	}
	return connection.search([
		["SINCE", new Date(row.internalDate - DAY_MS)],
		["BEFORE", new Date(row.internalDate + DAY_MS)],
	]);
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
	const row = await storedRowOf(deps, account, messageId);
	if (row === undefined) return "Unrecognisable";
	const named = isValidMessageId(row.messageIdHeader);
	if (!named && (await storedHashOf(deps, row)) === undefined) {
		return "Unrecognisable";
	}

	const [served] = await connection.fetchMessages([uid]);
	if (!served?.envelope) return "No";
	const mail = sightedMailOf(served);
	if (named && isSameEnvelopeAndSize(mail, row)) return "Yes";
	const contentHash = await storedHashOf(deps, row);
	if (contentHash === undefined) return "No";
	if (isTooLargeToCompare(mail)) return "Unrecognisable";
	const body = await connection.fetchMessageBody(uid);
	return body !== null && contentHashOf(body) === contentHash ? "Yes" : "No";
};

/**
 * Finds a stored mail in a folder after the server moved or copied it without
 * saying which UID it got: by its Message-ID, or by its arrival day without one.
 * Each hit is held against the row by envelope, and by content when that leaves
 * doubt. Read-only (EXAMINE, not SELECT) — a verification probe, never a write.
 *
 * `Absent` lets a caller remove the row, so it needs proof, and only a search by
 * Message-ID gives it. The arrival day can change when a mail is filed again, and
 * whether a server finds a mail by the text of its Date differs per server. So a
 * mail without a Message-ID is never absent. Nor is one without a Date when a mail
 * with its Message-ID is there: it is known by its arrival day, which may differ.
 *
 * A mail that another row lists is that row's, and is never the answer. A row
 * that lists the UID of a mail it does not describe is stale, and lists nothing.
 * Of the rest it answers the HIGHEST: uids ascend with arrival inside a UIDVALIDITY, so
 * a copy that has just landed outranks every copy of the same mail the folder
 * already held (issue #1122). Where nothing was delivered, the highest is simply
 * the newest copy that was there before, and a caller that has not ruled that
 * case out binds itself to that one.
 *
 * What is known about the mail is read once, for every folder that is asked.
 */
export const mailFinderFor = (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): MailFinder => {
	let stored: Awaited<ReturnType<typeof storedRowOf>>;
	return async (connection, { mailboxId, fullPath, uidValidity }) => {
		stored ??= await storedRowOf(deps, account, messageId);
		const row = stored;
		if (row === undefined) return { kind: "Unsearchable" };
		const named = isValidMessageId(row.messageIdHeader);
		if (!named && (await storedHashOf(deps, row)) === undefined) {
			return { kind: "Unsearchable" };
		}
		const isProvable = named && isPlainWord(row.messageIdHeader ?? "");

		const box = await connection.openBox(fullPath, true);
		const uids = await searchLikely(connection, row);
		if (uids.length === 0 && isProvable) return { kind: "Absent" };

		const likely: SightedMail[] = [];
		for (let start = 0; start < uids.length; start += ENVELOPES_PER_FETCH) {
			const asked = uids.slice(start, start + ENVELOPES_PER_FETCH);
			const hits = await connection.fetchEnvelopeSnapshots(asked);
			if (hits.filter((hit) => hit.envelope).length < asked.length) {
				throw new Error(
					`FETCH returned no envelope for some of the mail found in ${fullPath}`,
				);
			}
			likely.push(
				...hits.map(sightedMailOf).filter((mail) => couldBeSameMail(mail, row)),
			);
		}
		likely.sort((a, b) => b.uid - a.uid);

		const others =
			likely.length > 0 &&
			mailboxId !== undefined &&
			box.uidvalidity === uidValidity
				? await deps.messageService.listByUids(
						mailboxId,
						likely.map((mail) => mail.uid),
					)
				: [];
		const facts =
			others.length === 0
				? []
				: await deps.messageService.listIdentityCandidates(
						account.accountConfigId,
						account.accountId,
						[],
						others.map((other) => other.messageId),
					);
		const isOthersMail = (mail: SightedMail): boolean =>
			facts.some(
				(other) =>
					other.messageId !== messageId &&
					other.uid === mail.uid &&
					isSameEnvelopeAndSize(mail, other),
			);

		let unclear = !isProvable || !row.dateRaw;
		let hasCopy = false;
		for (const mail of likely) {
			if (isOthersMail(mail)) {
				hasCopy = true;
				continue;
			}
			if (named && isSameEnvelopeAndSize(mail, row)) {
				return { kind: "Found", uid: mail.uid };
			}
			const match = await matchContent(deps, mail, [row], () =>
				connection.fetchMessageBody(mail.uid),
			);
			if (match.kind === "Same") return { kind: "Found", uid: mail.uid };
			if (match.kind === "MailGone") {
				throw new Error(`FETCH returned no body for a mail in ${fullPath}`);
			}
			unclear = true;
		}
		if (unclear) return { kind: "Unclear" };
		return hasCopy ? { kind: "Absent", hasCopy } : { kind: "Absent" };
	};
};
