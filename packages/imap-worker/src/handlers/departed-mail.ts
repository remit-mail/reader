import type {
	AccountItem,
	MailboxItem,
	MailboxLease,
	RowPlacement,
} from "@remit/data-ports";
import {
	isAllMail,
	isGoneOnceErasedFrom,
} from "@remit/data-ports/virtual-copy";
import {
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isFolderMutationInFlight,
	isReadToTheEnd,
	listSince,
	mailFinderFor,
	readSyncChoice,
} from "@remit/mailbox-service";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { SyncMessagesEvent } from "../events.js";
import { messageSyncServiceFor } from "../message-sync-service.js";
import { emitMailboxResync } from "./emit-resync.js";

const UIDS_PER_READ = 5000;

export interface Round {
	ctx: ProcessContext;
	account: AccountItem;
	connection: IImapConnection;
	lease: MailboxLease;
}

/**
 * Removes the rows of a folder that the mail server no longer lists there. It runs
 * once a round has read all news of the folder.
 *
 * It reconciles and never waits (imap-mutations R2). The UIDs of the rows are read
 * before the server is asked, so a mail that arrives in between is not taken for one
 * that left. Only a complete answer counts. A row that a move takes along meanwhile
 * no longer stands here with its UID, and stays.
 *
 * A row goes when an earlier round missed it too (`missedBefore`). In between, this
 * folder waits behind the inbox and Junk, where the filters or the spam check can
 * move a mail that comes in as new. So a mail that another program moved there takes
 * its row along instead, and Remit moves nothing.
 *
 * With a date from which the account reads, the server is still asked for all mail, so an
 * older mail never looks like one that left. An older mail whose row has no UID can't be
 * looked for, because no round reads it, so its row stays until `letGoOfMail` takes it.
 */
export const removeDeparted = async (
	round: Round,
	mailboxId: string,
	missedBefore: readonly string[] = [],
): Promise<void> => {
	const { ctx, account, connection, lease } = round;
	const { mailbox: mailboxService, message: messageService } = ctx.client;
	const { accountId } = account;
	const batchSize = ctx.config.headerBatchSize;
	const folder = await mailboxService.get(accountId, mailboxId);
	if (isCursorRebuildNeeded(folder.cursorState)) return;
	const { from } = await readSyncChoice(ctx.client.accountSetting, account);

	const stored = await storedUidsOf(ctx, mailboxId);
	const guarded = guardConnectionCursor(
		connection,
		{ mailboxService },
		accountId,
		folder,
	);
	const { messages, uidnext } = await guarded.openBox(
		folder.fullPath,
		true,
		true,
	);
	const listed = new Set(await guarded.search(["ALL"]));
	const isComplete =
		listed.size >= Math.max(messages.total, folder.messageCount);
	if (!isComplete) {
		await mailboxService.update(accountId, mailboxId, { uidNext: 1 });
		return;
	}

	// A row has UID 0 after a renumbering that found no mail for it, or because it
	// shared its UID. The mail can be one that is still to be read, and `uidNext` says
	// that all was.
	const isAllRead = folder.uidNext === uidnext;
	const unlisted = stored
		.filter((uid) => !listed.has(uid) && (uid > 0 || isAllRead))
		.reverse();
	const placed = await messageService.listActivePlacements(
		mailboxId,
		unlisted.slice(0, 2 * batchSize),
		2 * batchSize,
	);
	const rows = placed.filter(
		({ uid, internalDate }) => uid > 0 || internalDate >= (from ?? 0),
	);
	const isUidShared = rows.some(
		({ uid }, at) => uid > 0 && uid === rows[at - 1]?.uid,
	);
	if (isUidShared) {
		await lease.renew();
		// The cursor goes first. A job that is cut off in between then reads the folder
		// once more, and no row goes unread.
		await readFromTheTop(ctx, folder);
		await takeSharedUids(ctx, mailboxId, unlisted);
		await emitMailboxResync(emitFrom(ctx), { accountId, mailboxId });
		return;
	}
	const missed = new Set(missedBefore);
	const gone = rows.filter(({ messageId }) => missed.has(messageId));
	const firstMissed = rows
		.filter(({ messageId }) => !missed.has(messageId))
		.slice(0, batchSize);

	// A server can show only the newest mails of a folder, and more of them later. So
	// what it shows below the lowest UID of today is mail that is still to be read.
	// With a date that is only the mail from then on.
	const { lastSyncUid, highWaterMarkUid } = folder;
	const wanted =
		from === undefined
			? [...listed]
			: await guarded.search([["SINCE", listSince(from)]]);
	const lowest = wanted.reduce(
		(low, uid) => Math.min(low, uid),
		wanted.length > 0 ? Number.POSITIVE_INFINITY : highWaterMarkUid + 1,
	);
	// A folder without a change counter reads that in every round.
	const isOlderToRead =
		wanted.some((uid) => uid < lastSyncUid) && folder.highestModseq !== "0";
	if (isOlderToRead) {
		await mailboxService.update(accountId, mailboxId, { highestModseq: "0" });
	} else if (highWaterMarkUid > 0 && lowest > lastSyncUid) {
		await mailboxService.savePosition(folder, { lastSyncUid: lowest });
	}

	if (gone.length > 0) await removeRows(round, folder, gone);
	if (firstMissed.length === 0 && !isOlderToRead) return;

	const emit = emitFrom(ctx);
	if (firstMissed.length > 0) {
		for (const filtered of await foldersWithChecks(ctx, accountId)) {
			if (filtered === mailboxId) continue;
			await emitMailboxResync(emit, { accountId, mailboxId: filtered });
		}
	}
	const next: Omit<SyncMessagesEvent, "eventId" | "timestamp"> = {
		type: "SYNC_MESSAGES",
		accountId,
		mailboxId,
		missed: firstMissed.map(({ messageId }) => messageId),
	};
	await emit(next);
};

/**
 * Removes a folder that the mail server no longer has, with the rows of its mail. A
 * folder that was renamed is a new folder, and its mail takes the rows along. So this
 * waits until every other folder is read, and the next folder sync asks again. One
 * that the server refuses can have the mail, so it counts as not read.
 */
export const removeGoneFolder = async (
	round: Round,
	folder: MailboxItem,
): Promise<void> => {
	const { ctx } = round;
	const { mailbox: mailboxService, message: messageService } = ctx.client;
	const { accountId, mailboxId } = folder;
	const { headerBatchSize } = ctx.config;
	const others = await mailboxService.listAllByAccount(accountId);
	if (!others.every(needsNoSyncFirst)) return;

	const rows = await messageService.listActivePlacements(
		mailboxId,
		(await storedUidsOf(ctx, mailboxId)).slice(0, headerBatchSize),
		headerBatchSize,
	);
	if (rows.length > 0) await removeRows(round, folder, rows);
	if (rows.length === headerBatchSize) {
		await emitMailboxResync(emitFrom(ctx), { accountId, mailboxId });
		return;
	}
	await mailboxService.deleteOnceEmpty(folder);
};

/**
 * Whether a sync has nothing to read in this folder first. It can't read one that a
 * change of ours is still on.
 */
const needsNoSyncFirst = (folder: MailboxItem): boolean =>
	!folder.statusRefused &&
	(isFolderMutationInFlight(folder) || isReadToTheEnd(folder));

/** The UIDs that the server gave the active rows of a folder, lowest first. */
const storedUidsOf = async (
	{ client }: ProcessContext,
	mailboxId: string,
): Promise<number[]> => {
	const stored: number[] = [];
	for (let more = true; more; ) {
		const page = await client.message.listUids(
			mailboxId,
			stored.at(-1) ?? -1,
			UIDS_PER_READ,
		);
		for (const uid of page) stored.push(uid);
		more = page.length === UIDS_PER_READ;
	}
	return stored;
};

/**
 * Takes the UID off all rows that share one of these. Of two rows with one UID, one is
 * of a mail with another UID, and nothing says which. Without a UID they stay until
 * the folder is read to its end. That one read gives every mail that is there its row
 * back, and the rows that are left have none.
 */
const takeSharedUids = async (
	{ client }: ProcessContext,
	mailboxId: string,
	uids: readonly number[],
): Promise<void> => {
	const given = uids.filter((uid) => uid > 0);
	for (let start = 0; start < given.length; start += UIDS_PER_READ) {
		const rows = await client.message.listByUids(
			mailboxId,
			given.slice(start, start + UIDS_PER_READ),
		);
		const active = rows.filter(({ status }) => status === "active");
		const shared = [...Map.groupBy(active, ({ uid }) => uid).values()]
			.filter(({ length }) => length > 1)
			.flat();
		await client.message.renumberUids(
			mailboxId,
			shared.map(({ messageId, uid }) => ({ messageId, uid, newUid: 0 })),
		);
	}
};

/** Has a folder read again from its newest mail down. Rows that are there stay as they are. */
const readFromTheTop = async (
	{ client }: ProcessContext,
	{ accountId, mailboxId, highWaterMarkUid }: MailboxItem,
): Promise<void> => {
	await client.mailbox.update(accountId, mailboxId, {
		lastSyncUid: highWaterMarkUid + 1,
		highestModseq: "0",
		uidNext: 1,
	});
};

/** The folders in which the filters or the spam check look at new mail. */
const foldersWithChecks = async (
	{ client }: ProcessContext,
	accountId: string,
): Promise<string[]> => {
	const folders = await client.mailbox.listAllByAccount(accountId);
	const junk = await client.mailboxSpecialUse.findJunkMailbox(accountId);
	return folders
		.filter(
			({ fullPath, mailboxId }) =>
				fullPath.toUpperCase() === "INBOX" || mailboxId === junk?.mailboxId,
		)
		.map(({ mailboxId }) => mailboxId);
};

const removeRows = async (
	round: Round,
	folder: MailboxItem,
	rows: readonly RowPlacement[],
): Promise<void> => {
	const { ctx, account, lease } = round;
	const left = await leftOutOfAllMail(round, folder, rows);
	await lease.renew();
	// A move or delete of ours that gave up may still have arrived, and its folder
	// then lists the mail again under the same id. So its labels wait for it.
	const { mailboxId } = folder;
	const mayHaveArrived = (row: RowPlacement): boolean =>
		row.abandonedMutation !== "none" || row.listedIn !== mailboxId;
	const mayReturn = left.filter(mayHaveArrived);
	const isGone = left.filter((row) => !mayHaveArrived(row));
	await ctx.client.message.deleteErased(mailboxId, mayReturn, "MayReturn");
	await ctx.client.message.deleteErased(mailboxId, isGone, "Gone");
	await tellChangeUndone(ctx.client, account);
	ctx.log.info(
		{ mailboxId, left: rows.length, removed: left.length },
		"Mail left its folder on the mail server; its rows followed",
	);
};

/**
 * Those of these rows whose mail isn't in All Mail. Where folders are labels, an
 * archived mail gets no new UID anywhere, because All Mail had it all along. So its
 * row moves there. A mail that nothing recognises there goes too, and All Mail is
 * read again, so that it comes in as new.
 */
const leftOutOfAllMail = async (
	{ ctx, account, connection, lease }: Round,
	folder: MailboxItem,
	rows: readonly RowPlacement[],
): Promise<readonly RowPlacement[]> => {
	const { mailbox, mailboxLock, message, storage } = ctx.client;
	const { accountId } = account;
	const folders = await mailbox.listAllByAccount(accountId);
	const allMail = folders.find(isAllMail);
	if (
		!allMail ||
		allMail.mailboxId === folder.mailboxId ||
		isGoneOnceErasedFrom(folder, folders)
	) {
		return rows;
	}

	const { executed, result } = await mailboxLock.withMailboxLock(
		allMail.mailboxId,
		"SYNC_MESSAGES",
		accountId,
		async (allMailLease) => {
			const guarded = guardConnectionCursor(
				connection,
				{ mailboxService: mailbox },
				accountId,
				allMail,
			);
			await guarded.openBox(allMail.fullPath, true, true);
			const sync = messageSyncServiceFor(ctx, account, guarded);
			const deps = {
				messageService: message,
				storageService: storage,
				log: ctx.log,
			};
			const left: RowPlacement[] = [];
			let isAllRecognised = true;
			for (const row of rows) {
				await lease.renew();
				await allMailLease.renew();
				const find = mailFinderFor(deps, account, row.messageId);
				const search = await find(guarded, allMail);
				if (search.kind === "Found") {
					await sync.followMove(account, allMail, row, search.uid);
					continue;
				}
				left.push(row);
				if (search.kind !== "Absent") isAllRecognised = false;
			}
			if (!isAllRecognised) await readFromTheTop(ctx, allMail);
			return left;
		},
	);
	if (!executed || !result) {
		throw new Error("All Mail is being synced; trying again");
	}
	return result;
};
