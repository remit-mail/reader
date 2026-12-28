import type {
	AccountItem,
	IMailboxRepository,
	IMessageRepository,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { isGoneOnceErasedFrom } from "@remit/data-ports/virtual-copy";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { isNoSelect } from "./attribute-mapper.js";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
import type { MailboxDeleteEvent } from "./mailbox-queue.js";
import {
	FolderChangeRefusedError,
	isFolderUnlistedUpstream,
	isMailboxPresentUpstream,
	MAIL_ON_ITS_WAY,
} from "./mailbox-upstream.js";
import { recognisedUids } from "./recognised-mail.js";
import { listSince } from "./sync-limit.js";
import type { IImapConnection, UidSet } from "./types.js";

/** A folder that moved on the server, and the path the server has it at now. */
export interface RenamedFolder {
	mailboxId: string;
	oldPath: string;
	newPath: string;
	delimiter: string;
}

export interface FolderChangeDeps {
	connection: IImapConnection;
	mailboxes: IMailboxRepository;
	messages: Pick<
		IMessageRepository,
		| "listAllByMailbox"
		| "listIdentityCandidates"
		| "deleteErased"
		| "hasPlacementOnTheWay"
	>;
	account: Pick<AccountItem, "accountConfigId" | "accountId">;
	/** From when on the account reads its mail, when it doesn't read all of it. */
	from?: number;
}

/**
 * The path at which the server lists a folder that was asked for as `path`. A server
 * can put its own prefix before it: Dovecot can store `Projects` as `INBOX.Projects`.
 */
export const listedPath = (
	onServer: ReadonlySet<string>,
	{ namespacePrefix }: Pick<MailboxItem, "namespacePrefix">,
	path: string,
): string | undefined => {
	if (onServer.has(path)) return path;
	const prefixed = `${namespacePrefix}${path}`;
	return !path.startsWith(namespacePrefix) && onServer.has(prefixed)
		? prefixed
		: undefined;
};

/** The folders of the server. A name that can't be opened is what a deleted folder leaves behind. */
const foldersOn = async (
	connection: IImapConnection,
): Promise<ReadonlySet<string>> =>
	new Set(
		(await connection.listMailboxes())
			.filter(({ attributes }) => !isNoSelect(attributes))
			.map(({ fullPath }) => fullPath),
	);

/** The server has the folder at `path`. Another folder of Remit can have that path already. */
export const settleFolder = async (
	mailboxes: Pick<IMailboxRepository, "settleAt" | "transition">,
	folder: MailboxItem,
	path: string,
): Promise<RenamedFolder | undefined> => {
	const { accountId, mailboxId, fullPath, hierarchyDelimiter } = folder;
	if (await mailboxes.settleAt(folder, path)) {
		return {
			mailboxId,
			oldPath: fullPath,
			newPath: path,
			delimiter: hierarchyDelimiter,
		};
	}
	await mailboxes.transition(accountId, mailboxId, {
		from: [MailboxSyncStatus.pending],
		to: MailboxSyncStatus.failed,
		set: { syncFailureReason: "There is already a folder with that name" },
	});
	return undefined;
};

export const createOnServer = async (
	{ connection, mailboxes }: FolderChangeDeps,
	folder: MailboxItem,
	subscribe: boolean | undefined,
): Promise<void> => {
	const { accountId, mailboxId, fullPath } = folder;
	const { path } = await connection
		.createMailbox(fullPath)
		.catch((error: unknown) => {
			if (!isMailboxPresentUpstream(error)) throw error;
			return { path: fullPath };
		});
	if (subscribe) await connection.subscribeMailbox(path);
	const { uidvalidity, messages } = await connection.openBox(path, true);
	await mailboxes.update(accountId, mailboxId, {
		uidValidity: uidvalidity,
		messageCount: messages.total,
	});
	await settleFolder(mailboxes, folder, path);
};

/** @returns Where the folder went */
export const renameOnServer = async (
	{ connection, mailboxes }: FolderChangeDeps,
	folder: MailboxItem,
): Promise<RenamedFolder | undefined> => {
	const { fullPath, pendingPath = fullPath } = folder;
	// An earlier try can have made it without hearing the answer.
	const folders = await foldersOn(connection);
	if (folders.has(fullPath)) {
		const { newPath } = await connection.renameMailbox(fullPath, pendingPath);
		return settleFolder(mailboxes, folder, newPath);
	}
	const landed = listedPath(folders, folder, pendingPath);
	if (landed) return settleFolder(mailboxes, folder, landed);
	throw new FolderChangeRefusedError(
		"The mail server no longer has a folder with this name",
	);
};

/**
 * Takes the mail that the person agreed to out of the folder, and then the folder
 * off the server when it is empty. A folder that got new mail stays with that mail.
 */
export const deleteOnServer = async (
	deps: FolderChangeDeps,
	folder: MailboxItem,
	{ uidValidity, lastUid, moveMailTo }: MailboxDeleteEvent,
): Promise<void> => {
	const { connection, mailboxes, messages } = deps;
	const { accountId, mailboxId, fullPath } = folder;
	if (fullPath.toUpperCase() === "INBOX") {
		throw new FolderChangeRefusedError("The inbox can't be deleted");
	}

	let mails = await countMail(connection, folder, uidValidity);
	if (mails && lastUid !== undefined) {
		await takeMail(deps, folder, {
			uidValidity,
			lastUid,
			moveMailTo,
			mails,
		});
		mails = await countMail(connection, folder, uidValidity);
	}
	if (mails && lastUid === undefined) {
		throw new FolderChangeRefusedError(
			`The folder still holds ${mails} ${mails === 1 ? "message" : "messages"} on the mail server, so it was not deleted`,
		);
	}
	if (mails) {
		await mailboxes.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.synced,
		});
		return;
	}
	// The row of a mail that still has to arrive would go with the folder, and its
	// mail would stay on the server without one.
	if (await messages.hasPlacementOnTheWay(mailboxId)) {
		throw new FolderChangeRefusedError(MAIL_ON_ITS_WAY);
	}
	// DELETE takes a path and whatever the folder there holds, so the count just before
	// it says both which folder that is and that it holds no mail.
	if (mails === 0) await connection.deleteMailbox(fullPath);
	await mailboxes.deleteMailboxWithMail(accountId, mailboxId);
};

/**
 * How many mails the folder holds on the server, or `undefined` when it is gone.
 * Another folder can have its path, and only UIDVALIDITY tells the two apart.
 */
const countMail = async (
	connection: IImapConnection,
	folder: MailboxItem,
	uidValidity: number,
): Promise<number | undefined> => {
	const read = await connection
		.readFolderIdentity(folder.fullPath)
		.catch((error: unknown) => {
			if (isFolderUnlistedUpstream(error)) return undefined;
			throw error;
		});
	if (!read) return undefined;
	if (read.outcome !== "Read" || uidValidity === 0) {
		throw new FolderChangeRefusedError(
			"The mail server did not say which folder this is, so it was not deleted",
		);
	}
	return read.uidValidity === uidValidity ? read.messages : undefined;
};

/** Those of these mails of the open folder that the server received from `from` on. */
const receivedFrom = async (
	connection: Pick<IImapConnection, "fetchEnvelopeSnapshots" | "search">,
	uids: readonly number[],
	from: number,
): Promise<Set<number>> => {
	const recent = new Set(await connection.search([["SINCE", listSince(from)]]));
	const asked = uids.filter((uid) => recent.has(uid));
	const received = new Set<number>();
	for (let start = 0; start < asked.length; start += ENVELOPES_PER_FETCH) {
		const mails = await connection.fetchEnvelopeSnapshots(
			asked.slice(start, start + ENVELOPES_PER_FETCH),
		);
		for (const { uid, internalDate } of mails) {
			if (internalDate.getTime() >= from) received.add(uid);
		}
	}
	return received;
};

/** Erases or moves all mail up to `lastUid`, and then its rows. */
const takeMail = async (
	{ connection, mailboxes, messages, account, from }: FolderChangeDeps,
	folder: MailboxItem,
	{
		uidValidity,
		lastUid,
		moveMailTo,
		mails,
	}: {
		uidValidity: number;
		lastUid: number;
		moveMailTo: string | null;
		mails: number;
	},
): Promise<void> => {
	const { mailboxId, fullPath } = folder;
	const box = await connection.openBox(fullPath, false, true);
	// Another folder took the path. The count that comes next says so too.
	if (box.uidvalidity !== uidValidity || lastUid === 0) return;
	const listed = await connection.search(["ALL"]);
	if (listed.length < mails) {
		throw new FolderChangeRefusedError(
			"The mail server did not list all mail in this folder, so nothing was deleted. Try again",
		);
	}
	const uids: UidSet = [`1:${lastUid}`];
	const rows = (await messages.listAllByMailbox(mailboxId)).filter(
		({ uid }) => uid > 0 && uid <= lastUid,
	);
	if (from !== undefined) {
		// The person can't have seen this mail in Remit, so they didn't agree to it.
		const held = new Set(rows.map(({ uid }) => uid));
		const unlisted = listed.filter((uid) => uid <= lastUid && !held.has(uid));
		const arrived = await receivedFrom(connection, unlisted, from);
		const hidden = unlisted.filter((uid) => !arrived.has(uid));
		if (hidden.length > 0) {
			throw new FolderChangeRefusedError(
				`The folder still holds ${hidden.length} older ${hidden.length === 1 ? "message" : "messages"} that Remit doesn’t show, so nothing was deleted. Choose all mail for this account first, or delete the folder in another mail app`,
			);
		}
	}
	const gone = new Set<number>();
	if (moveMailTo) {
		if (!(await connection.moveOut(uids, moveMailTo))) {
			throw new FolderChangeRefusedError(
				`Moving the mail in “${fullPath}” to “${moveMailTo}” failed: the mail server refused it`,
			);
		}
	} else {
		const known = await leavingForGood(
			{ connection, mailboxes, messages, account },
			folder,
			rows,
		);
		for (const uid of (await connection.deleteMessages(uids)).unmarked) {
			if (known.has(uid)) gone.add(uid);
		}
	}
	for (const [fate, isGone] of [
		["Gone", true],
		["MayReturn", false],
	] as const) {
		await messages.deleteErased(
			mailboxId,
			rows.filter(({ uid }) => gone.has(uid) === isGone),
			fate,
		);
	}
	// A server can refuse to delete the open folder.
	await connection.closeBox();
};

/**
 * The UIDs of the mail that is gone for good once it is erased, unless somebody
 * marked it `\Deleted` before. A client that moves by COPY plus `\Deleted` leaves
 * a marked original behind, so a marked mail can be in another folder.
 */
const leavingForGood = async (
	{ connection, mailboxes, messages, account }: FolderChangeDeps,
	folder: MailboxItem,
	rows: readonly MessageItem[],
): Promise<ReadonlySet<number>> => {
	const folders = await mailboxes.listAllByAccount(folder.accountId);
	if (!isGoneOnceErasedFrom(folder, folders)) return new Set();
	const { recognised } = await recognisedUids(
		messages,
		account,
		connection,
		rows,
	);
	return recognised;
};
