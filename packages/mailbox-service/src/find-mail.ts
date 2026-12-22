import type {
	IdentityCandidate,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import {
	type ContentComparisonDeps,
	matchContent,
	servedHashOf,
	storedBodyOf,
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
	 * other content, or content that could not be read. Or the mail has nothing the
	 * server can search for, so finding none says nothing. There is no UID here,
	 * because nothing proves it and a row bound to it would later delete that mail.
	 * The row stays as well.
	 */
	| { kind: "Unclear" }
	/**
	 * The folder answered, and holds no such mail: every mail that shares what no
	 * server changes with the one searched for was looked at.
	 */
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
): Promise<(IdentityCandidate & { sentDate: number }) | undefined> => {
	const [stored] = await deps.messageService.listIdentityCandidates(
		account.accountConfigId,
		account.accountId,
		[],
		[messageId],
	);
	const { sentDate } = stored ?? {};
	if (sentDate === undefined) return undefined;
	if (isValidMessageId(stored.messageIdHeader)) return { ...stored, sentDate };
	const contentHash = await storedHashOf(deps, stored);
	return contentHash === undefined
		? undefined
		: { ...stored, sentDate, contentHash };
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The Date of a mail as it was written, to search for as text. A server reads
 * dates with a parser of its own: Dovecot does not find an ISO date by its day.
 * The longest run of plain characters, because servers differ in how they join a
 * folded line and decode the other characters.
 */
const dateTextOf = (raw: Buffer): string | undefined => {
	const ends = [raw.indexOf("\n\n"), raw.indexOf("\n\r\n")].filter(
		(index) => index !== -1,
	);
	const header = raw.toString("latin1", 0, Math.min(raw.length, ...ends));
	const [, date = ""] =
		/^date[ \t]*:(.*(?:\r?\n[ \t].*)*)/im.exec(header) ?? [];
	const [longest] = (date.match(/[\x20-\x7e]+/g) ?? [])
		.map((run) => run.trim())
		.sort((a, b) => b.length - a.length);
	return longest || undefined;
};

/**
 * The mails of the open folder that can be this one: those with its Message-ID,
 * or, without one, those with its Date and those that arrived around the day it
 * did. Never by size, because a server may add a header when it files the mail.
 *
 * IMAP compares whole days in a time zone of its own, so a day on either side is
 * asked for.
 */
const searchLikely = async (
	connection: Pick<IImapConnection, "search">,
	row: IdentityCandidate,
	dateText: string | undefined,
): Promise<number[]> => {
	if (isValidMessageId(row.messageIdHeader)) {
		return connection.search([["HEADER", "Message-ID", row.messageIdHeader]]);
	}
	const sent =
		dateText === undefined
			? []
			: await connection.search([["HEADER", "Date", dateText]]);
	const received = await connection.search([
		["SINCE", new Date(row.internalDate - DAY_MS)],
		["BEFORE", new Date(row.internalDate + DAY_MS)],
	]);
	return [...new Set([...sent, ...received])];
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
	connection: Pick<IImapConnection, "fetchMessages" | "streamMessageBody">,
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
	const content = await servedHashOf(connection, uid);
	if (content.kind === "Unreadable") return "Unrecognisable";
	return content.kind === "Hash" && content.hash === contentHash ? "Yes" : "No";
};

/**
 * Finds a stored mail in a folder after the server moved or copied it without
 * saying which UID it got: by its Message-ID, or by its date when it has none.
 * Each hit is held against the row by envelope, and by content when that leaves
 * doubt. Read-only (EXAMINE, not SELECT) — a verification probe, never a write.
 *
 * `Absent` lets a caller remove the row, so it needs proof: the server was asked
 * for text that is in the mail itself, the Message-ID or the Date. A mail without
 * a Date is listed under the day it arrived, and that can change when it is filed
 * again. So for such a mail, only a search by Message-ID that finds nothing is
 * proof.
 *
 * A mail that another row lists is that row's, and is never the answer. A row
 * that lists the UID of a mail it does not describe is stale, and lists nothing.
 * Of the rest it answers the HIGHEST: uids ascend with arrival inside a UIDVALIDITY, so
 * a copy that has just landed outranks every copy of the same mail the folder
 * already held (issue #1122). Where nothing was delivered, the highest is simply
 * the newest copy that was there before, and a caller that has not ruled that
 * case out binds itself to that one.
 */
export const mailFinderFor = (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): MailFinder => {
	/** Read once, however many folders are asked. */
	let storedDateText: Promise<string | undefined> | undefined;
	const readDateText = async (row: IdentityCandidate) => {
		const raw = await storedBodyOf(deps, row);
		return raw && dateTextOf(raw);
	};
	return async (connection, { mailboxId, fullPath, uidValidity }) => {
		const row = await recognisableMail(deps, account, messageId);
		if (row === undefined) return { kind: "Unsearchable" };
		const named = isValidMessageId(row.messageIdHeader);
		if (!named) storedDateText ??= readDateText(row);
		const dateText = await storedDateText;
		const isDated = Boolean(row.dateRaw) && (named || dateText !== undefined);

		const box = await connection.openBox(fullPath, true);
		const uids = await searchLikely(connection, row, dateText);
		if (uids.length === 0 && named) return { kind: "Absent" };

		const hits = await connection.fetchEnvelopeSnapshots(uids);
		if (hits.filter((hit) => hit.envelope).length < uids.length) {
			throw new Error(
				`FETCH returned no envelope for some of the mail found in ${fullPath}`,
			);
		}
		const likely = hits
			.map(sightedMailOf)
			.filter((mail) => couldBeSameMail(mail, row))
			.sort((a, b) => b.uid - a.uid);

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

		let unclear = !isDated;
		for (const mail of likely) {
			if (isOthersMail(mail)) continue;
			if (named && isSameEnvelopeAndSize(mail, row)) {
				return { kind: "Found", uid: mail.uid };
			}
			const match = await matchContent(deps, mail, [row], () =>
				servedHashOf(connection, mail.uid),
			);
			if (match.kind === "Same") return { kind: "Found", uid: mail.uid };
			if (match.kind === "MailGone") {
				throw new Error(`FETCH returned no body for a mail in ${fullPath}`);
			}
			unclear = true;
		}
		return unclear ? { kind: "Unclear" } : { kind: "Absent" };
	};
};
