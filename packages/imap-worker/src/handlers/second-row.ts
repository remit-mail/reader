import type {
	AccountItem,
	IdentityCandidate,
	MailboxItem,
} from "@remit/data-ports";
import { MailboxCursorState, MessageStatus } from "@remit/domain-enums";
import {
	couldBeSameMail,
	type IImapConnection,
	isBeingErased,
	type StrayRow,
	sourcesOfWaitingCopies,
	strayRowsOf,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { SyncMessagesEvent } from "../events.js";
import { isMoveGivenUp } from "./erase-claim.js";

interface OpenFolder {
	ctx: ProcessContext;
	account: AccountItem;
	mailbox: Pick<MailboxItem, "mailboxId" | "fullPath">;
	connection: IImapConnection;
}

/**
 * `mayHaveLeft` when the folder gave out the UID and nothing is there now: the row
 * can have had a mail of its own, that another program took.
 */
type Stray = StrayRow & { mayHaveLeft: boolean };

const strayRowsAmong = async (
	{ ctx: { client, log }, account, mailbox, connection }: OpenFolder,
	rows: readonly IdentityCandidate[],
	readOnly = false,
): Promise<Stray[]> => {
	const stray = await strayRowsOf(
		{ messageService: client.message, storageService: client.storage, log },
		account,
		connection,
		rows.filter(
			(row) =>
				row.status !== MessageStatus.deleted &&
				uidMailboxIdOf(row) === mailbox.mailboxId,
		),
	);
	const isEmpty = ({ uid, hidesMail }: StrayRow) => uid > 0 && !hidesMail;
	const { uidnext } = stray.some(isEmpty)
		? await connection.openBox(mailbox.fullPath, readOnly, true)
		: { uidnext: 0 };
	return stray.map((row) => ({
		...row,
		mayHaveLeft: isEmpty(row) && row.uid < uidnext,
	}));
};

const candidates = (
	{ ctx: { client }, account }: OpenFolder,
	sentDates: number[],
	messageIds: string[],
) =>
	client.message.listIdentityCandidates(
		account.accountConfigId,
		account.accountId,
		sentDates,
		messageIds,
	);

/** The rows of this mail and of every mail that looks the same. */
const rowsLike = async (
	folder: OpenFolder,
	messageId: string,
): Promise<IdentityCandidate[]> => {
	const [own] = await candidates(folder, [], [messageId]);
	if (own?.sentDate === undefined) return [];
	return (await candidates(folder, [own.sentDate], [])).filter((row) =>
		couldBeSameMail(row, own),
	);
};

/** Cloudflare's store takes 2 MB in one value; this many ids stay far below it. */
const IDS_PER_READ = 5000;

const rowsById = async (
	folder: OpenFolder,
	messageIds: readonly string[],
): Promise<IdentityCandidate[]> => {
	const rows: IdentityCandidate[] = [];
	for (let start = 0; start < messageIds.length; start += IDS_PER_READ) {
		const ids = messageIds.slice(start, start + IDS_PER_READ);
		rows.push(...(await candidates(folder, [], ids)));
	}
	return rows;
};

/**
 * Gives these rows the UID of their mail. A row that had the UID of another mail
 * stood in its place in the list, so the folder is rebuilt to list that one.
 */
const giveOwnUids = async (
	{ ctx, account, mailbox }: OpenFolder,
	stray: readonly StrayRow[],
): Promise<void> => {
	const { accountId } = account;
	const { mailboxId } = mailbox;
	await ctx.client.message.renumberUids(
		mailboxId,
		stray.map(({ messageId, uid, ownUid }) => ({
			messageId,
			uid,
			newUid: ownUid,
		})),
	);
	if (!stray.some(({ hidesMail }) => hidesMail)) return;
	await ctx.client.mailbox.update(accountId, mailboxId, {
		cursorState: MailboxCursorState.cursor_invalid,
	});
	const resync: Omit<SyncMessagesEvent, "eventId" | "timestamp"> = {
		type: "SYNC_MESSAGES",
		accountId,
		mailboxId,
	};
	await emitFrom(ctx)(resync);
};

/** Opens the folder. The second row of a mail can have the UID of another mail, or none. */
const strayRowOf = async (
	folder: OpenFolder,
	messageId: string,
	readOnly: boolean,
): Promise<Stray | undefined> => {
	await folder.connection.openBox(folder.mailbox.fullPath, readOnly);
	const stray = await strayRowsAmong(
		folder,
		await rowsLike(folder, messageId),
		readOnly,
	);
	return stray.find((row) => row.messageId === messageId);
};

/**
 * The UID to send a move of this row with. The row gets it first: a move that is
 * sent again after a lost answer must not find the UID of another mail in it. When
 * its mail may have left, the move leaves the other copy alone, and the search for
 * the mail decides (imap-mutations R2).
 */
export const ownUidOf = async (
	folder: OpenFolder,
	{ messageId, uid }: { messageId: string; uid: number },
): Promise<number> => {
	const own = await strayRowOf(folder, messageId, false);
	if (!own || own.mayHaveLeft) return uid;
	await giveOwnUids(folder, [own]);
	return own.ownUid;
};

/**
 * The UID to make a copy of this row from. When its mail may have left, that is the
 * other mail: they are the same. The mail stays where it is, so the row gets its UID
 * in `settleRow`, once the copy has ended. Before that, a copy that is sent again
 * would find its folder waiting for a rebuild.
 */
export const uidToCopy = async (
	folder: OpenFolder,
	{ messageId, uid }: { messageId: string; uid: number },
): Promise<{ uid: number; settleRow?: () => Promise<void> }> => {
	const own = await strayRowOf(folder, messageId, true);
	if (!own) return { uid };
	if (own.mayHaveLeft) return { uid: own.ownUid };
	return { uid: own.ownUid, settleRow: () => giveOwnUids(folder, [own]) };
};

/**
 * Brings the rows of the mails that an erase is about to claim to one UID, so that
 * the claim takes all rows of a mail or none. It reconciles (imap-mutations R2): a
 * row that waits for a move or a copy, or whose move gave up, keeps its UID for the
 * job that settles it, and `neededUids` has the UID of its mail. So does a row whose
 * mail may have left: the search for that mail settles it.
 */
export const gatherRows = async (
	folder: OpenFolder,
	about: string | string[],
): Promise<{ gathered: string[]; neededUids: ReadonlySet<number> }> => {
	const { message } = folder.ctx.client;
	const { mailboxId } = folder.mailbox;
	const found = await strayRowsAmong(
		folder,
		typeof about === "string"
			? await rowsLike(folder, about)
			: await rowsById(folder, about),
	);
	if (found.length === 0) return { gathered: [], neededUids: new Set() };
	const ids = found.map(({ messageId }) => messageId);
	const copied = await sourcesOfWaitingCopies(
		message,
		folder.account.accountId,
		ids,
	);
	const now = new Map(
		(await message.get(ids)).map((row) => [row.messageId, row]),
	);
	const neededUids = new Set<number>();
	const stray = found.filter(({ messageId, ownUid, mayHaveLeft }) => {
		const row = now.get(messageId);
		if (!row || isBeingErased(row)) return false;
		const isWanted =
			row.mailboxId !== mailboxId ||
			copied.has(messageId) ||
			isMoveGivenUp(row, mailboxId);
		if (isWanted) neededUids.add(ownUid);
		return !isWanted && !mayHaveLeft;
	});
	await giveOwnUids(folder, stray);
	return { gathered: stray.map(({ messageId }) => messageId), neededUids };
};
