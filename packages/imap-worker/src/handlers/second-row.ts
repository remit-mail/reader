import type {
	AccountItem,
	IdentityCandidate,
	MailboxItem,
} from "@remit/data-ports";
import { MailboxCursorState, MessageStatus } from "@remit/domain-enums";
import {
	couldBeSameMail,
	type IImapConnection,
	type StrayRow,
	strayRowsOf,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { SyncMessagesEvent } from "../events.js";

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
		? await connection.openBox(mailbox.fullPath, false, true)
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

/**
 * Opens the folder, and answers with the UID to send a move of this row with. The second row of a mail can have none, one that its folder never gave
 * out, or that of another mail. When its mail may have left, a move leaves the other
 * copy alone, and the round of the folder decides (imap-mutations R2).
 */
export const ownUidOf = async (
	folder: OpenFolder,
	{ messageId, uid }: { messageId: string; uid: number },
): Promise<number> => {
	const { connection, mailbox } = folder;
	await connection.openBox(mailbox.fullPath, false);
	const stray = await strayRowsAmong(folder, await rowsLike(folder, messageId));
	const own = stray.find((row) => row.messageId === messageId);
	if (!own) return uid;
	if (own.mayHaveLeft) return uid;
	await giveOwnUids(folder, [own]);
	return own.ownUid;
};
