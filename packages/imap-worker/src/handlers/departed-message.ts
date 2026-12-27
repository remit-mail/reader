import type {
	AccountItem,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import {
	isAllMail,
	isLabelAccountFolder,
	isVirtualCopyMailbox,
} from "@remit/data-ports/virtual-copy";
import { MailboxSyncStatus } from "@remit/domain-enums";
import {
	ENVELOPES_PER_FETCH,
	type IImapConnection,
	isCursorRebuildNeeded,
	isFolderClosedUpstream,
	isNoSelect,
	MIN_CUT_OFF,
	parseImapAttributes,
	type ReadMails,
	readMails,
	type SoughtMail,
} from "@remit/mailbox-service";
import type { EmitEvent } from "../emit.js";
import type { PlacementMovePushEvent } from "../events.js";

/**
 * Has every folder asked for the mail of a row that was given back, or, with
 * `departedFrom`, for all mail that left a folder. The push job does it, outside
 * the account's line, so nothing else waits for the answer.
 */
export const requestSearch = async (
	emit: EmitEvent,
	{ accountId, accountConfigId }: AccountItem,
	messageId: string,
	about: Pick<
		PlacementMovePushEvent,
		"departedFrom" | "isErase" | "soughtBefore" | "isMoreLeft"
	> = {},
): Promise<void> => {
	const event: Omit<PlacementMovePushEvent, "eventId" | "timestamp"> = {
		type: "PLACEMENT_MOVE_PUSH",
		accountId,
		accountConfigId,
		messageId,
		...about,
	};
	await emit(event);
};

/** Puts one question to the mail server, on a connection that is free for it. */
export type AskServer = <T>(
	question: (connection: IImapConnection) => Promise<T>,
) => Promise<T>;

export type Whereabouts =
	/**
	 * `mailbox` is absent for a folder that Remit has no row for yet. `read` is what
	 * the mail was recognised in, for a caller that asks the folder again.
	 */
	| { kind: "Found"; fullPath: string; mailbox?: MailboxItem; read: ReadMails }
	/**
	 * A folder may hold the mail, or could not be asked. `isPassing` when the
	 * folders changed meanwhile, so that a later search can still tell.
	 */
	| { kind: "InDoubt"; isPassing: boolean }
	/**
	 * `isCertain` when every folder was read as far as a search could be behind.
	 * Otherwise a second look is due. `isAllShown` is false when the server can hold
	 * mail that it doesn't show, and then "nowhere" doesn't say that the mail is gone.
	 */
	| { kind: "Nowhere"; isCertain: boolean; isAllShown: boolean };

/** Each look takes in the mail that arrived during the one before. */
const MAX_LOOKS = 5;

/** So that a long search lets other work have the connection. */
const MAILS_PER_QUESTION = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A folder as it was when it was asked. */
interface Asked {
	uidvalidity: number;
	uidnext: number;
	isWholeFolder: boolean;
}

/**
 * Which folder holds each of these mails, that are not at their uid. A copy that
 * another row stands for is not the mail of this one.
 *
 * Only a "no" from every folder makes a mail gone. A folder that cannot be opened
 * leaves doubt, and the search goes on, because a later folder can still show the
 * mail. The folders are the ones the server lists now, because another client can
 * have made the folder it moved the mail to. A folder that Remit has a row for and
 * that isn't listed is asked too: a list can leave a folder out for a moment. A view
 * such as All Mail holds a second copy, so it is asked last and a real folder wins.
 *
 * **What a folder's "no" rests on.** A search by Message-ID is enough for the
 * mail that sync has read, because sync held each of them against the rows. A
 * search can run behind the newest mail, so what sync has not read is read here.
 * UIDNEXT says how many that can be, and a list with fewer isn't certain.
 * A mail that no search can prove absent needs every mail of the folder read. All
 * mails share that, and so do so many mails that reading takes fewer commands
 * than searching. Sync passes a mail without a row where folders are labels, so
 * there a search alone is not certain.
 *
 * **Mail that moves meanwhile.** The folders are asked one after the other, so a
 * mail can move from one that is still to be asked to one that has already
 * answered. Adding a mail to a folder always changes the folder's UIDNEXT
 * (RFC 9051 2.3.1.1). So every folder is looked at again, and what arrived is
 * read too, until a look finds nothing new.
 */
export const whereaboutsOf = async (
	{
		ask,
		mailboxService,
	}: {
		ask: AskServer;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
	},
	accountId: string,
	mails: readonly SoughtMail[],
): Promise<Map<string, Whereabouts>> => {
	const known = await mailboxService.listAllByAccount(accountId);
	const foldersAreLabels = known.some(isVirtualCopyMailbox);
	const dates = new Set(mails.map(({ sentDate }) => sentDate));
	const answers = new Map<string, Whereabouts>();
	const asked = new Map<string, Asked>();
	const uncertain = new Set<SoughtMail>(
		mails.filter(({ sentDate }) => sentDate === undefined),
	);
	const notFound = () =>
		mails.filter(({ messageId }) => answers.get(messageId)?.kind !== "Found");
	const doubt = (doubted: readonly SoughtMail[], isPassing = false) => {
		for (const { messageId } of doubted) {
			answers.set(messageId, { kind: "InDoubt", isPassing });
		}
	};
	const first = await ask((connection) => foldersToAsk(connection, known));
	const outOfView = new Set<SoughtMail>();

	const askFolder = async (fullPath: string, before?: Asked): Promise<void> => {
		const mailbox = known.find((row) => row.fullPath === fullPath);
		const wanted = notFound();
		const { uids, isProven, ...folder } = await ask(async (connection) => {
			const { uidvalidity, uidnext, messages } = await connection.openBox(
				fullPath,
				true,
				true,
			);
			const arrivedFrom = async (uid: number): Promise<number[]> =>
				uidnext <= uid
					? []
					: (await connection.search([["UID", `${uid}:*`]])).filter(
							(arrived) => arrived >= uid,
						);
			if (fullPath === first.allMail && messages.total >= MIN_CUT_OFF) {
				for (const mail of await olderThanShown(connection, wanted)) {
					outOfView.add(mail);
				}
			}
			const opened = { uidvalidity, uidnext };
			if (before) {
				const uids = await arrivedFrom(before.uidnext);
				return {
					...opened,
					isWholeFolder: before.isWholeFolder,
					isProven: uids.length >= uidnext - before.uidnext,
					uids,
				};
			}
			const readable = wanted.filter(({ sentDate }) => sentDate !== undefined);
			if (
				readable.some(({ isSearchable }) => !isSearchable) ||
				readable.length > Math.ceil(messages.total / ENVELOPES_PER_FETCH)
			) {
				const uids = await connection.search(["ALL"]);
				const isWholeFolder = uids.length >= messages.total;
				return { ...opened, isWholeFolder, isProven: isWholeFolder, uids };
			}
			const readBySync =
				mailbox !== undefined &&
				!isCursorRebuildNeeded(mailbox.cursorState) &&
				mailbox.uidValidity === uidvalidity
					? mailbox.uidNext
					: 1;
			const uids = await arrivedFrom(readBySync);
			return {
				...opened,
				isWholeFolder: false,
				isProven: !foldersAreLabels && uids.length >= uidnext - readBySync,
				uids,
			};
		});
		if (!folder.uidvalidity || !folder.uidnext) {
			doubt(wanted);
			return;
		}

		const alike = new Map<number, ReadMails["mails"][number][]>();
		for (let start = 0; start < uids.length; start += ENVELOPES_PER_FETCH) {
			const some = uids.slice(start, start + ENVELOPES_PER_FETCH);
			const mailsRead = await ask(async (connection) => {
				const { uidvalidity } = await connection.openBox(fullPath, true);
				if (uidvalidity !== folder.uidvalidity) {
					throw new Error(`${fullPath} was renumbered during a search`);
				}
				return readMails(connection, some);
			});
			for (const mail of mailsRead) {
				const same = alike.get(mail.sentDate);
				if (same) same.push(mail);
				else if (dates.has(mail.sentDate)) alike.set(mail.sentDate, [mail]);
			}
		}

		const alikeOf = ({ sentDate }: SoughtMail) =>
			sentDate === undefined ? undefined : alike.get(sentDate);
		const toFind: SoughtMail[] = [];
		for (const mail of wanted) {
			const isAbsent =
				folder.isWholeFolder && mail.sentDate !== undefined && !alikeOf(mail);
			if (!isAbsent) toFind.push(mail);
			else if (!isProven) uncertain.add(mail);
		}
		for (let start = 0; start < toFind.length; start += MAILS_PER_QUESTION) {
			const some = toFind.slice(start, start + MAILS_PER_QUESTION);
			await ask(async (connection) => {
				for (const mail of some) {
					const read = {
						mails: alikeOf(mail) ?? [],
						isWholeFolder: folder.isWholeFolder,
					};
					const { kind } = await mail.find(
						connection,
						mailbox ?? { fullPath },
						read,
					);
					if (kind === "Found") {
						answers.set(mail.messageId, { kind, fullPath, mailbox, read });
					} else if (kind !== "Absent") {
						doubt([mail]);
					} else if (!isProven) {
						uncertain.add(mail);
					}
				}
			});
		}
		asked.set(fullPath, folder);
	};

	for (const fullPath of first.paths) {
		if (notFound().length === 0) return answers;
		await askFolder(fullPath).catch((error: unknown) => {
			if (!isFolderClosedUpstream(error)) throw error;
			doubt(notFound(), first.unlisted.has(fullPath));
		});
	}

	for (let look = 1; ; look += 1) {
		const open = mails.filter(({ messageId }) => !answers.has(messageId));
		if (open.length === 0) return answers;
		const now = await ask((connection) => foldersToAsk(connection, known));
		const changed: string[] = [];
		let isSameFolders = now.paths.length === asked.size;
		for (const fullPath of now.paths) {
			const before = asked.get(fullPath);
			const { uidvalidity, uidnext } = await ask((connection) =>
				connection.openBox(fullPath, true, true),
			);
			if (before?.uidvalidity !== uidvalidity) isSameFolders = false;
			else if (before.uidnext !== uidnext) changed.push(fullPath);
		}
		if (!isSameFolders || look === MAX_LOOKS) {
			doubt(open, true);
			return answers;
		}
		if (changed.length === 0) {
			for (const mail of open) {
				answers.set(mail.messageId, {
					kind: "Nowhere",
					isCertain: !uncertain.has(mail),
					isAllShown: first.isAllShown && !outOfView.has(mail),
				});
			}
			return answers;
		}
		for (const fullPath of changed) {
			await askFolder(fullPath, asked.get(fullPath));
		}
	}
};

/** How many of its mails say how far All Mail reaches back. */
const FIRST_MAILS = 50;

/**
 * The mails that the open folder may be cut off above. It reaches back past a mail
 * when the first mails that it shows, by UID and so in the order in which it got
 * them, are all older. That then holds for each newer mail as well, so a few
 * questions are enough for many mails.
 *
 * IMAP compares whole days in a time zone of its own, so a day on either side
 * counts as the same. imapflow rounds a time of day up to the next day.
 */
const olderThanShown = async (
	connection: IImapConnection,
	mails: readonly SoughtMail[],
): Promise<SoughtMail[]> => {
	const first = (await connection.search(["ALL"]))
		.sort((a, b) => a - b)
		.slice(0, FIRST_MAILS);
	if (first.length < FIRST_MAILS) return [...mails];
	const oldestFirst = mails.toSorted((a, b) => a.internalDate - b.internalDate);
	let from = 0;
	let to = oldestFirst.length;
	for (let at = 0; from < to; at = Math.floor((from + to) / 2)) {
		const day = Math.floor(oldestFirst[at].internalDate / DAY_MS);
		const older = await connection.search([
			["UID", first.join(",")],
			["BEFORE", new Date((day - 1) * DAY_MS)],
		]);
		if (older.length >= FIRST_MAILS) to = at;
		else from = at + 1;
	}
	return oldestFirst.slice(0, from);
};

interface FoldersToAsk {
	/** Every folder that can hold mail, views last. */
	paths: string[];
	/** Those that Remit has a row for and the server doesn't list. */
	unlisted: ReadonlySet<string>;
	allMail: string | undefined;
	/** False for an account that files by label and doesn't list All Mail. */
	isAllShown: boolean;
}

const foldersToAsk = async (
	connection: IImapConnection,
	known: readonly MailboxItem[],
): Promise<FoldersToAsk> => {
	const listed = (await connection.listMailboxes()).map((folder) => ({
		...folder,
		specialUse: parseImapAttributes(folder.attributes).specialUse,
	}));
	const unlisted = known.filter(
		({ fullPath, syncStatus }) =>
			syncStatus === MailboxSyncStatus.synced &&
			!listed.some((folder) => folder.fullPath === fullPath),
	);
	const folders = [
		...listed.filter(({ attributes }) => !isNoSelect(attributes)),
		...unlisted,
	];
	const allMail = listed.find(isAllMail)?.fullPath;
	return {
		paths: [
			...folders.filter((folder) => !isVirtualCopyMailbox(folder)),
			...folders.filter(isVirtualCopyMailbox),
		].map(({ fullPath }) => fullPath),
		unlisted: new Set(unlisted.map(({ fullPath }) => fullPath)),
		allMail,
		isAllShown: allMail !== undefined || !listed.some(isLabelAccountFolder),
	};
};
