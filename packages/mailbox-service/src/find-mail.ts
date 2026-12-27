import type {
	IdentityCandidate,
	IMessageRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import { MessageStatus } from "@remit/domain-enums";
import { contentHashOf } from "./content-hash.js";
import {
	type ContentComparisonDeps,
	isTooLargeToCompare,
	matchContent,
	storedHashOf,
} from "./identify-sightings.js";
import {
	canBeMailOf,
	couldBeSameMail,
	isSameEnvelopeAndSize,
	likenessOf,
	type SightedMail,
	sightedMailOf,
} from "./mail-identity.js";
import { lacksSource, uidMailboxIdOf } from "./placement-settled.js";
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
	 * the one searched for was looked at, or every mail it has was read.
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

/**
 * Mails of a folder that were read one by one. A search can run behind the mail
 * of its folder, or leave a mail out, and reading it can't.
 */
export interface ReadMails {
	/** At least those with the Date of the mail that is looked for. */
	mails: readonly SightedMail[];
	/** Every mail in the folder was read, so no search is needed to say "absent". */
	isWholeFolder: boolean;
}

/** Asks a folder, on the connection given, which UID one stored mail has there. */
export type MailFinder = (
	connection: IImapConnection,
	folder: SearchedFolder,
	read?: ReadMails,
) => Promise<MailSearch>;

/** A stored mail that every folder is asked for. */
export interface SoughtMail {
	messageId: string;
	/** What its Date says; none for a mail without one, which reading can't prove absent. */
	sentDate: number | undefined;
	internalDate: number;
	/** A search by its Message-ID proves that a folder doesn't hold it. */
	isSearchable: boolean;
	find: MailFinder;
}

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

type StoredRow = IdentityCandidate & { sentDate: number };

const storedRowsOf = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageIds: string[],
): Promise<StoredRow[]> => {
	const stored = await deps.messageService.listIdentityCandidates(
		account.accountConfigId,
		account.accountId,
		[],
		messageIds,
	);
	return stored.flatMap(({ sentDate, ...row }) =>
		sentDate === undefined ? [] : [{ ...row, sentDate }],
	);
};

const storedRowOf = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): Promise<StoredRow | undefined> =>
	(await storedRowsOf(deps, account, [messageId]))[0];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A search by arrival day can match thousands of mails, and Dovecot refuses a
 * FETCH that names 15,000 of them.
 */
export const ENVELOPES_PER_FETCH = 500;

/**
 * The envelopes of these mails of the open folder. A mail that was removed since
 * it was listed is left out. One that has just arrived may show only from the next
 * command on, so what wasn't served is asked for once more. One that is still there
 * and wasn't served then fails the read, because it could be the mail that is
 * looked for.
 */
export const readMails = async (
	connection: Pick<IImapConnection, "fetchEnvelopeSnapshots" | "search">,
	uids: readonly number[],
): Promise<SightedMail[]> => {
	const read: SightedMail[] = [];
	const unservedOf = async (asked: number[]): Promise<number[]> => {
		if (asked.length === 0) return [];
		const served = (await connection.fetchEnvelopeSnapshots(asked)).filter(
			({ envelope }) => envelope,
		);
		read.push(...served.map(sightedMailOf));
		const servedUids = new Set(served.map(({ uid }) => uid));
		return asked.filter((uid) => !servedUids.has(uid));
	};
	for (let start = 0; start < uids.length; start += ENVELOPES_PER_FETCH) {
		const late = await unservedOf(
			uids.slice(start, start + ENVELOPES_PER_FETCH),
		);
		const unserved = await unservedOf(late);
		if (
			unserved.length > 0 &&
			(await connection.search([["UID", unserved.join(",")]])).length > 0
		) {
			throw new Error("FETCH returned no envelope for some mail of a folder");
		}
	}
	return read;
};

/**
 * Whether a server can find this text as it stands in a header. It may decode the
 * header before it searches: join folded lines, change the spaces, and read encoded
 * words and other character sets. One plain word stays the same through all of that.
 */
const isPlainWord = (text: string): boolean =>
	/^[\x21-\x7e]+$/.test(text) && !text.includes("=?");

const isSearchable = ({ messageIdHeader }: IdentityCandidate): boolean =>
	isValidMessageId(messageIdHeader) && isPlainWord(messageIdHeader ?? "");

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
 * and size with the mail next to it. Content never proves a mail that the
 * envelope says is another one.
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
	if (!canBeMailOf(row, mail)) return "No";
	const contentHash = await storedHashOf(deps, row);
	if (contentHash === undefined) return "No";
	if (isTooLargeToCompare(mail)) return "Unrecognisable";
	const body = await connection.fetchMessageBody(uid);
	return body !== null && contentHashOf(body) === contentHash ? "Yes" : "No";
};

/** A second row of a mail, that doesn't have the UID of the mail. */
export interface StrayRow {
	messageId: string;
	uid: number;
	/** The UID at which the server shows the mail of this row. */
	ownUid: number;
	/** The server shows another mail at the UID the row has now. */
	hidesMail: boolean;
}

/**
 * Of these rows, which all have a UID of the open folder, those that stand for a
 * mail that another one of them lists, without having its UID. Only the server
 * tells them from two mails that look the same. It is asked only about rows that
 * look alike and differ in UID.
 */
export const strayRowsOf = async (
	deps: FindMailDeps,
	account: AccountScope,
	connection: Pick<
		IImapConnection,
		"fetchEnvelopeSnapshots" | "fetchMessages" | "fetchMessageBody" | "search"
	>,
	rows: readonly IdentityCandidate[],
): Promise<StrayRow[]> => {
	const uidsOf = (group: readonly IdentityCandidate[]) => [
		...new Set(group.map(({ uid }) => uid)),
	];
	const alike = [...Map.groupBy(rows, likenessOf).values()].filter(
		(group) => uidsOf(group).length > 1,
	);
	const served = new Map(
		(
			await readMails(
				connection,
				uidsOf(alike.flat()).filter((uid) => uid > 0),
			)
		).map((mail) => [mail.uid, mail]),
	);
	const isAt = async (row: IdentityCandidate, uid: number) => {
		const mail = served.get(uid);
		if (!mail) return false;
		if (
			isValidMessageId(row.messageIdHeader) &&
			isSameEnvelopeAndSize(mail, row)
		) {
			return true;
		}
		const { messageId } = row;
		return (
			(await isStoredMailAt(deps, account, messageId, connection, uid)) ===
			"Yes"
		);
	};
	const stray: StrayRow[] = [];
	for (const group of alike) {
		for (const row of group) {
			if (await isAt(row, row.uid)) continue;
			for (const ownUid of uidsOf(group)) {
				if (ownUid === row.uid || !(await isAt(row, ownUid))) continue;
				const { messageId, uid } = row;
				stray.push({ messageId, uid, ownUid, hidesMail: served.has(uid) });
				break;
			}
		}
	}
	return stray;
};

/**
 * Finds a stored mail in a folder after the server moved or copied it without
 * saying which UID it got: by its Message-ID, or by its arrival day without one.
 * Each hit is held against the row by envelope, and by content when that leaves
 * doubt. Read-only (EXAMINE, not SELECT) — a verification probe, never a write.
 *
 * `Absent` lets a caller remove the row, so it needs proof. A search by
 * Message-ID gives it, and so does a folder of which every mail was read. The
 * arrival day can change when a mail is filed again, and whether a server finds a
 * mail by the text of its Date differs per server. So a search never says that a
 * mail without a Message-ID is absent. When the folder was read, such a mail is
 * held against every mail with its Date. A mail without a Date is known by its
 * arrival day, which may differ, so it is absent only when a search by its
 * Message-ID finds nothing.
 *
 * A mail that another row lists is that row's, and is never the answer. For a fresh
 * copy, neither is the mail of a row whose move out of the folder still waits: that
 * move would take it along. A row that lists the UID of a mail it does not describe
 * is stale, and lists nothing.
 * Of the rest it answers the HIGHEST: uids ascend with arrival inside a UIDVALIDITY, so
 * a copy that has just landed outranks every copy of the same mail the folder
 * already held (issue #1122). Where nothing was delivered, the highest is simply
 * the newest copy that was there before, and a caller that has not ruled that
 * case out binds itself to that one.
 */
const findStoredMail = async (
	deps: FindMailDeps,
	account: AccountScope,
	row: StoredRow,
	connection: IImapConnection,
	{ mailboxId, fullPath, uidValidity }: SearchedFolder,
	read: ReadMails,
): Promise<MailSearch> => {
	const named = isValidMessageId(row.messageIdHeader);
	const searchable = isSearchable(row);
	const wasRead = read.isWholeFolder && !!row.dateRaw;
	if (wasRead && read.mails.length === 0) return { kind: "Absent" };
	if (!wasRead && !named && (await storedHashOf(deps, row)) === undefined) {
		return { kind: "Unsearchable" };
	}

	// Read before the server is asked, so that no move ends in between.
	const beside = lacksSource(row)
		? await deps.messageService.listIdentityCandidates(
				account.accountConfigId,
				account.accountId,
				[row.sentDate],
				[],
			)
		: [];
	const box = await connection.openBox(fullPath, true);
	const hits = wasRead ? [] : await searchLikely(connection, row);
	if (hits.length === 0 && read.mails.length === 0 && searchable) {
		return { kind: "Absent" };
	}
	const readUids = new Set(read.mails.map(({ uid }) => uid));
	const likely = [
		...read.mails,
		...(await readMails(
			connection,
			hits.filter((uid) => !readUids.has(uid)),
		)),
	]
		.filter((mail) =>
			searchable || !wasRead
				? couldBeSameMail(mail, row)
				: mail.sentDate === row.sentDate,
		)
		.sort((a, b) => b.uid - a.uid);

	const isNumbered = mailboxId !== undefined && box.uidvalidity === uidValidity;
	const others =
		likely.length > 0 && isNumbered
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
	const standing = isNumbered
		? beside.filter(
				(other) =>
					other.status !== MessageStatus.deleted &&
					uidMailboxIdOf(other) === mailboxId,
			)
		: [];
	const isOthersMail = (mail: SightedMail): boolean =>
		[...facts, ...standing].some(
			(other) =>
				other.messageId !== row.messageId &&
				other.uid === mail.uid &&
				isSameEnvelopeAndSize(mail, other),
		);

	let unclear = !(searchable || wasRead) || !row.dateRaw;
	for (const mail of likely) {
		if (isOthersMail(mail)) continue;
		if (named && isSameEnvelopeAndSize(mail, row)) {
			return { kind: "Found", uid: mail.uid };
		}
		// Without a stored body, an equal envelope says nothing certain about a mail
		// that has no Message-ID.
		if (!named && (await storedHashOf(deps, row)) === undefined) {
			unclear = true;
			continue;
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
	return unclear ? { kind: "Unclear" } : { kind: "Absent" };
};

const NOTHING_READ: ReadMails = { mails: [], isWholeFolder: false };

/** {@link findStoredMail} for one mail; what is known about it is read once, for every folder that is asked. */
export const mailFinderFor = (
	deps: FindMailDeps,
	account: AccountScope,
	messageId: string,
): MailFinder => {
	let stored: StoredRow | undefined;
	return async (connection, folder, read = NOTHING_READ) => {
		stored ??= await storedRowOf(deps, account, messageId);
		if (stored === undefined) return { kind: "Unsearchable" };
		return findStoredMail(deps, account, stored, connection, folder, read);
	};
};

const MAILS_PER_READ = 500;

/**
 * The same for many mails. What is stored about a mail is read again when a folder
 * is asked for it, because most folders answer without it.
 */
export const soughtMailsOf = async (
	deps: FindMailDeps,
	account: AccountScope,
	messageIds: readonly string[],
): Promise<SoughtMail[]> => {
	const sought: SoughtMail[] = [];
	for (let start = 0; start < messageIds.length; start += MAILS_PER_READ) {
		const some = messageIds.slice(start, start + MAILS_PER_READ);
		for (const row of await storedRowsOf(deps, account, some)) {
			sought.push(soughtMailOf(deps, account, row));
		}
	}
	return sought;
};

const soughtMailOf = (
	deps: FindMailDeps,
	account: AccountScope,
	row: StoredRow,
): SoughtMail => {
	const { messageId, internalDate } = row;
	return {
		messageId,
		sentDate: row.dateRaw ? row.sentDate : undefined,
		internalDate,
		isSearchable: isSearchable(row),
		find: (connection, folder, read) =>
			mailFinderFor(deps, account, messageId)(connection, folder, read),
	};
};
