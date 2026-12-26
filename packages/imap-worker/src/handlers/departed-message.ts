import type {
	AccountItem,
	IMailboxRepository,
	MailboxItem,
} from "@remit/data-ports";
import { isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import {
	ENVELOPES_PER_FETCH,
	type FlatMailboxInfo,
	type IImapConnection,
	isCursorRebuildNeeded,
	isFolderClosedUpstream,
	isNoSelect,
	type MailFinder,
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
	departedFrom?: string,
): Promise<void> => {
	const event: Omit<PlacementMovePushEvent, "eventId" | "timestamp"> = {
		type: "PLACEMENT_MOVE_PUSH",
		accountId,
		accountConfigId,
		messageId,
		departedFrom,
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
	/** A folder may hold the mail, or could not be asked. */
	| { kind: "InDoubt" }
	/**
	 * `isCertain` when every folder was read as far as a search could be behind.
	 * Otherwise a second look is due.
	 */
	| { kind: "Nowhere"; isCertain: boolean };

/** Each look takes in the mail that arrived during the one before. */
const MAX_LOOKS = 5;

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
 * mail. The folders are the ones the server lists now, not the ones Remit has
 * rows for: another client can have made the folder it moved the mail to. A view
 * such as All Mail holds a second copy, so it is asked last and a real folder wins.
 *
 * **What a folder's "no" rests on.** A search by Message-ID is enough for the
 * mail that sync has read, because sync held each of them against the rows. A
 * search can run behind the newest mail, so what sync has not read is read here.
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
	const doubt = (doubted: readonly SoughtMail[]) => {
		for (const { messageId } of doubted) {
			answers.set(messageId, { kind: "InDoubt" });
		}
	};

	const byReading = mails.filter(({ sentDate }) => sentDate !== undefined);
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
			const opened = { uidvalidity, uidnext };
			if (before) {
				return {
					...opened,
					isWholeFolder: before.isWholeFolder,
					isProven: true,
					uids: await arrivedFrom(before.uidnext),
				};
			}
			const readable = byReading.filter((mail) => wanted.includes(mail));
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
				mailbox.uidValidity === uidvalidity &&
				(mailbox.uidNext > 1 || uidnext === 1)
					? mailbox.uidNext
					: undefined;
			return {
				...opened,
				isWholeFolder: false,
				isProven: readBySync !== undefined && !foldersAreLabels,
				uids: readBySync === undefined ? [] : await arrivedFrom(readBySync),
			};
		});
		if (!folder.uidvalidity || !folder.uidnext) {
			doubt(wanted);
			return;
		}

		const alike: ReadMails["mails"][number][] = [];
		for (let start = 0; start < uids.length; start += ENVELOPES_PER_FETCH) {
			const some = uids.slice(start, start + ENVELOPES_PER_FETCH);
			const mailsRead = await ask(async (connection) => {
				const { uidvalidity } = await connection.openBox(fullPath, true);
				if (uidvalidity !== folder.uidvalidity) {
					throw new Error(`${fullPath} was renumbered during a search`);
				}
				return readMails(connection, some);
			});
			alike.push(...mailsRead.filter(({ sentDate }) => dates.has(sentDate)));
		}

		await ask(async (connection) => {
			for (const mail of wanted) {
				const read = {
					mails: alike.filter(({ sentDate }) => sentDate === mail.sentDate),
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
		asked.set(fullPath, folder);
	};

	for (const fullPath of await ask(foldersToAsk)) {
		if (notFound().length === 0) return answers;
		await askFolder(fullPath).catch((error: unknown) => {
			if (!isFolderClosedUpstream(error)) throw error;
			doubt(notFound());
		});
	}

	for (let look = 1; ; look += 1) {
		const open = mails.filter(({ messageId }) => !answers.has(messageId));
		if (open.length === 0) return answers;
		const now = await ask(foldersToAsk);
		const changed: string[] = [];
		let isSameFolders = now.length === asked.size;
		for (const fullPath of now) {
			const before = asked.get(fullPath);
			const { uidvalidity, uidnext } = await ask((connection) =>
				connection.openBox(fullPath, true, true),
			);
			if (before?.uidvalidity !== uidvalidity) isSameFolders = false;
			else if (before.uidnext !== uidnext) changed.push(fullPath);
		}
		if (!isSameFolders || look === MAX_LOOKS) {
			doubt(open);
			return answers;
		}
		if (changed.length === 0) {
			for (const mail of open) {
				answers.set(mail.messageId, {
					kind: "Nowhere",
					isCertain: !uncertain.has(mail),
				});
			}
			return answers;
		}
		for (const fullPath of changed) {
			await askFolder(fullPath, asked.get(fullPath));
		}
	}
};

/**
 * Whether the mail may still be in some folder. It answers "moved or gone", never
 * "moved here". It runs in the account's line, so it reads no folder and stops at
 * the first doubt.
 */
export const mayStillExist = async (
	{
		connection,
		mailboxService,
		findMail,
	}: {
		connection: IImapConnection;
		mailboxService: Pick<IMailboxRepository, "listAllByAccount">;
		findMail: MailFinder;
	},
	accountId: string,
): Promise<boolean> => {
	const known = await mailboxService.listAllByAccount(accountId);
	const before = new Map<string, string>();
	for (const fullPath of await foldersToAsk(connection)) {
		const mailbox = known.find((row) => row.fullPath === fullPath);
		const arrivals = await arrivalsOf(connection, fullPath)
			.then(async (arrivals) => {
				const search = await findMail(connection, mailbox ?? { fullPath });
				return search.kind === "Absent" ? arrivals : undefined;
			})
			.catch((error: unknown) => {
				if (!isFolderClosedUpstream(error)) throw error;
				return undefined;
			});
		if (arrivals === undefined) return true;
		before.set(fullPath, arrivals);
	}

	const after = await foldersToAsk(connection);
	if (after.length !== before.size) return true;
	for (const fullPath of after) {
		const arrivals = await arrivalsOf(connection, fullPath);
		if (arrivals === undefined || arrivals !== before.get(fullPath)) {
			return true;
		}
	}
	return false;
};

/** The folders that can hold mail, views last. */
const foldersToAsk = async (connection: IImapConnection): Promise<string[]> => {
	const folders = (await connection.listMailboxes()).filter(
		({ attributes }) => !isNoSelect(attributes),
	);
	const isView = ({ fullPath, attributes }: FlatMailboxInfo): boolean =>
		isVirtualCopyMailbox({
			fullPath,
			specialUse: parseImapAttributes(attributes).specialUse,
		});
	return [
		...folders.filter((folder) => !isView(folder)),
		...folders.filter(isView),
	].map(({ fullPath }) => fullPath);
};

/**
 * What changes when a mail arrives in the folder; none when the server does not
 * say. Selected again even when it is open, because an open session need not
 * have heard of a mail that arrived.
 */
const arrivalsOf = async (
	connection: IImapConnection,
	fullPath: string,
): Promise<string | undefined> => {
	const { uidvalidity, uidnext } = await connection.openBox(
		fullPath,
		true,
		true,
	);
	return uidvalidity && uidnext ? `${uidvalidity}:${uidnext}` : undefined;
};
