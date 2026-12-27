import type {
	AccountItem,
	MailboxItem,
	MessageItem,
	RowPlacement,
} from "@remit/data-ports";
import {
	CalendarSuggestionState,
	MailboxSyncStatus,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	couldBeSameMail,
	departedOf,
	guardConnectionCursor,
	type IImapConnection,
	isFolderMutationInFlight,
	isGivenBack,
	MailboxCursorPausedError,
	mayBeErased,
	type SoughtMail,
	soughtMailsOf,
	stillUnlistedOf,
	unlistedRowsOf,
} from "@remit/mailbox-service";
import pMap from "p-map";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type {
	PlacementMovePushEvent,
	SyncMessageBodyEvent,
} from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { messageSyncServiceFor } from "../message-sync-service.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import {
	type AskServer,
	requestSearch,
	type Whereabouts,
	whereaboutsOf,
} from "./departed-message.js";
import {
	endGoneFolderSearch,
	listGoneFolders,
	mailToSearchIn,
} from "./gone-folders.js";
import { emitMailboxResync } from "./message-move.js";

/** Keeps an event far below what a queue takes. */
const MAILS_PER_SECOND_LOOK = 1000;

/** Keeps a job far below the time and memory it may take. The next one takes the rest. */
const MAILS_PER_SEARCH = 5000;

/** The entry in the lock store that says when the last search for a mail that was given back began. */
const SEARCH_BEGAN = "DEPARTED_MAIL_SEARCH";

const SETTLE_CONCURRENCY = 20;

/** Following a mail takes many steps, one after the other. */
const FOLLOWS_PER_SEARCH = 300;

/**
 * Looks for mail that left its folder without Remit: another program took it, and
 * only the server can say whether it is somewhere else or gone. It is asked for by
 * a move or delete that found its mail in neither folder and gave the row back,
 * and by a sync round that misses mail.
 *
 * One search is for many such mails of the folder, because each search asks every
 * folder of the account. When it leaves some, it asks for another round of the
 * folder, which finds them. A job whose row a search has written after the job was
 * sent has nothing left to do.
 *
 * It reconciles (imap-mutations R2) and holds nothing up: it is not in the
 * account's line, and it gives the connection back between its questions. It
 * writes only while a row stands as it was read, so sync, or a new move of the
 * same mail, wins.
 *
 * A row goes only when every folder said "no", and what arrived meanwhile did too.
 * When a server's search can be behind the mail, that takes a second look at that
 * very mail, in an event that says which mails had the first one. The app is told
 * after the second. When the server can hold mail that it doesn't show, only a mail
 * that the person moved or deleted goes. A row with labels stays while another row
 * lists a copy, unless the person asked to erase this very mail for good, also in
 * an Empty Trash that was cut off. So does a
 * row with an answer to its invitation, unless the person moved or deleted the mail.
 * In every other case the row stays, marked `abandoned`: a move or delete shows as
 * not done, and no later sync round asks for the mail again. A cause that passes,
 * such as a folder that somebody made meanwhile, is tried again first.
 *
 * A row goes as a mail that may return, also when the person asked to erase it for
 * good: the server can have it and not show it.
 */
export const searchDepartedMail = async (
	event: PlacementMovePushEvent,
	ctx: ProcessContext,
	account: AccountItem,
	receiveCount: number,
): Promise<void> => {
	const { log, config } = ctx;
	const { messageId, departedFrom, soughtBefore } = event;
	const isErase = event.isErase ?? false;
	if (soughtBefore && receiveCount === 1) {
		throw new Error(
			`No folder shows some mail that left ${departedFrom}; asking once more before its rows go`,
		);
	}
	const [message] = await ctx.client.message.get([messageId]);
	const givenBack =
		(departedFrom === undefined || soughtBefore) &&
		message &&
		isGivenBack(message)
			? message
			: undefined;
	const wasLookedAt =
		givenBack !== undefined &&
		receiveCount === 1 &&
		(await wasSearchedFor(ctx, account, givenBack, event.timestamp)) &&
		!(isErase && (await hasLabels(ctx, givenBack)));
	const mailboxId =
		departedFrom ?? (wasLookedAt ? undefined : givenBack?.mailboxId);

	if (mailboxId === undefined) {
		// The attempt or job before this one can have stopped between its write and
		// the notice. An app that reads once too often shows nothing wrong.
		if (receiveCount > 1 || wasLookedAt) {
			await tellChangeUndone(ctx.client, account);
		}
		log.info(
			{ messageId, accountId: account.accountId, wasLookedAt },
			"No pending placement move and no row to search for; nothing to do",
		);
		return;
	}
	const row = await findMailboxRow(
		ctx.client.mailbox,
		account.accountId,
		mailboxId,
	);
	const gone =
		row.kind === "gone"
			? (await listGoneFolders(ctx.client, account)).find(
					(folder) => folder.mailboxId === mailboxId,
				)
			: undefined;
	// The search of all mail of a folder that is gone is enough. It would leave out a
	// filing that was given back, because nobody asked for that one.
	if (
		gone &&
		!departedFrom &&
		givenBack?.abandonedMutation === MessageMutation.none
	) {
		await ctx.client.message.transitionPlacement(messageId, asRead(givenBack), {
			syncStatus: MessageSyncStatus.synced,
		});
	}
	const source =
		row.kind === "present" ? row.mailbox : departedFrom ? gone : undefined;
	if (!source) {
		await tellChangeUndone(ctx.client, account);
		return;
	}

	let isAnswered = true;
	await withOAuthLifecycle(
		buildLifecycleDeps(ctx.client.secrets, ctx.client.account, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const ask: AskServer = (question) => {
				const scope = ctx.pool.borrow(account, credentials);
				return scope
					.getConnection()
					.then(question)
					.finally(() => scope.release());
			};
			isAnswered = await search(
				source,
				givenBack,
				event,
				ctx,
				account,
				receiveCount,
				ask,
			);
		},
	).catch(async (error: unknown) => {
		if (error instanceof MailboxCursorPausedError) {
			log.info(
				{ mailboxId, cursorState: error.state },
				"Search for departed mail stopped: a folder is being renumbered, and that settles its rows",
			);
			return;
		}
		if (receiveCount >= config.attempts.placementMove) {
			await tellChangeUndone(ctx.client, account);
		}
		throw error;
	});
	if (isAnswered) await tellChangeUndone(ctx.client, account);
};

/**
 * Whether another search has taken this row in since the job was sent. Other jobs
 * write a row too, so only a write after such a search began counts. A search takes
 * in the rows of other mail only when a person moved or deleted that mail. In a large
 * folder it also leaves out the ones without a UID.
 */
const wasSearchedFor = async (
	{ client }: ProcessContext,
	{ accountId }: AccountItem,
	{ mailboxId, uid, abandonedMutation, updatedAt }: MessageItem,
	sentAt: number,
): Promise<boolean> => {
	if (uid === 0 || abandonedMutation === MessageMutation.none) return false;
	const last = await client.mailboxLock.get(accountId, mailboxId, SEARCH_BEGAN);
	return !!last && last.acquiredAt > sentAt && updatedAt >= last.acquiredAt;
};

/** What a row must still say when its search ends (R3). */
const asRead = ({ status, syncStatus, mailboxId, uid }: RowPlacement) => ({
	status,
	syncStatus,
	mailboxId,
	uid,
});

/**
 * Resolves `false` when the app has nothing to read yet: the mail that the search is
 * about still waits for its second look, or every mail does.
 */
const search = async (
	source: MailboxItem,
	givenBack: MessageItem | undefined,
	event: PlacementMovePushEvent,
	ctx: ProcessContext,
	account: AccountItem,
	receiveCount: number,
	ask: AskServer,
): Promise<boolean> => {
	const { messageId, departedFrom, isErase, soughtBefore } = event;
	const { log, config } = ctx;
	const {
		mailbox: mailboxService,
		message: messageService,
		storage: storageService,
	} = ctx.client;
	const { accountId } = account;
	const { mailboxId } = source;

	if (departedFrom === undefined) {
		// It is a note and holds nothing. A host can keep a lock until its release, so
		// the next search releases it before it writes its own.
		const { mailboxLock } = ctx.client;
		await mailboxLock.releaseLock(
			accountId,
			mailboxId,
			SEARCH_BEGAN,
			mailboxId,
		);
		await mailboxLock.tryAcquireLock(
			mailboxId,
			SEARCH_BEGAN,
			accountId,
			mailboxId,
			-1,
		);
	}

	const askSource = <T>(
		question: (connection: IImapConnection) => Promise<T>,
	): Promise<T> =>
		ask(async (connection) => {
			const guarded = guardConnectionCursor(
				connection,
				{ mailboxService },
				accountId,
				source,
			);
			await guarded.openBox(source.fullPath, true, true);
			return question(guarded);
		});
	// Nobody can ask a folder that is gone, and all its mail has left it.
	const isSourceGone = source.syncStatus === MailboxSyncStatus.gone;
	const listed = new Set(
		isSourceGone
			? []
			: await askSource((connection) => connection.search(["ALL"])),
	);
	const among =
		soughtBefore &&
		new Map(soughtBefore.map(({ messageId, uid }) => [messageId, uid]));
	const rows = new Map<string, RowPlacement>();
	const addDeparted = async (some: readonly RowPlacement[]) => {
		const departed = isSourceGone
			? some
			: await askSource((connection) => departedOf(connection, some));
		for (const row of departed) rows.set(row.messageId, row);
	};
	// It can stand below all that the folder shows, or have no UID.
	if (
		givenBack &&
		!listed.has(givenBack.uid) &&
		(!among || among.get(givenBack.messageId) === givenBack.uid)
	) {
		await addDeparted([givenBack]);
	}
	let isMoreLeft = event.isMoreLeft ?? false;
	const others = among
		? [await stillUnlistedOf(listed, messageService, mailboxId, among)]
		: unlistedRowsOf(
				listed,
				messageService,
				mailboxId,
				givenBack || isSourceGone ? "Asked" : "Settled",
			);
	for await (const some of others) {
		if (rows.size >= MAILS_PER_SEARCH) {
			isMoreLeft = true;
			break;
		}
		await addDeparted(some);
	}
	const endSearch = async () => {
		if (!isSourceGone) return;
		// The other parts of a second look may still have their mail to settle.
		const areOthersWaiting =
			soughtBefore &&
			!isMoreLeft &&
			(await mailToSearchIn(ctx.client, mailboxId));
		if (!areOthersWaiting)
			await endGoneFolderSearch(ctx.client, account, mailboxId);
	};
	if (rows.size === 0) {
		await endSearch();
		return true;
	}

	const count = { found: 0, gone: 0, inDoubt: 0, hasCopy: 0 };
	const keep = (row: RowPlacement) =>
		messageService.transitionPlacement(row.messageId, asRead(row), {
			syncStatus: MessageSyncStatus.abandoned,
			// Nobody sees a row in a folder that is gone, and no later round asks again.
			...(isSourceGone ? { abandonedMutation: MessageMutation.none } : {}),
		});
	const isOwn = (row: RowPlacement) => row.messageId === givenBack?.messageId;
	const isAsked = (row: RowPlacement) =>
		isOwn(row) ||
		(isGivenBack(row) && row.abandonedMutation !== MessageMutation.none);
	const found: Found[] = [];
	const unproven: NonNullable<typeof soughtBefore> = [];
	let isAnotherLookDue = false;
	const settle = async (
		mail: SoughtMail,
		where: Whereabouts | undefined,
	): Promise<void> => {
		const row = rows.get(mail.messageId);
		if (!row || !where) return;
		if (where.kind === "Found" && row.uid !== 0) {
			if (isOwn(row)) found.unshift({ ...where, row, mail });
			else found.push({ ...where, row, mail });
		} else if (
			where.kind === "InDoubt" &&
			where.isPassing &&
			receiveCount < config.attempts.placementMove
		) {
			isAnotherLookDue = true;
		} else if (where.kind !== "Nowhere") {
			// A row without a UID can be any of the mails that look like it. The sync
			// of their folder binds it by content.
			count.inDoubt += 1;
			await keep(row);
		} else if (!where.isAllShown && !isAsked(row) && !mayBeErased(row)) {
			count.inDoubt += 1;
			await keep(row);
		} else if (!where.isCertain && !soughtBefore) {
			unproven.push({ messageId: row.messageId, uid: row.uid });
		} else if (
			!(isErase && isOwn(row)) &&
			!mayBeErased(row) &&
			((await hasLabels(ctx, row)) ||
				(!isAsked(row) && (await hasAnswer(ctx, account, row)))) &&
			(await isCopyListed(ctx, account, row))
		) {
			count.hasCopy += 1;
			await keep(row);
		} else if (
			await messageService.deleteIfPlacement(
				row.messageId,
				asRead(row),
				"MayReturn",
			)
		) {
			count.gone += 1;
		}
	};
	const mails = await soughtMailsOf(
		{ messageService, storageService, log },
		account,
		[...rows.keys()],
	);
	const whereabouts = await whereaboutsOf(
		{ ask, mailboxService },
		accountId,
		mails,
	);
	// A row that says nothing about its mail can't be searched for.
	const sought = new Set(mails.map((mail) => mail.messageId));
	for (const row of rows.values()) {
		if (sought.has(row.messageId)) continue;
		count.inDoubt += 1;
		await keep(row);
	}
	// Copies of one mail go one after the other: whether a row goes can depend on
	// the row of its copy.
	await pMap(
		Map.groupBy(mails, ({ sentDate }) => sentDate).values(),
		async (copies) => {
			for (const mail of copies) {
				await settle(mail, whereabouts.get(mail.messageId));
			}
		},
		{ concurrency: SETTLE_CONCURRENCY },
	);
	// While all of these wait for their second look, the last one asks for the round.
	const isAnswered = unproven.length < rows.size;
	for (let at = 0; at < unproven.length; at += MAILS_PER_SECOND_LOOK) {
		await requestSearch(emitFrom(ctx), account, messageId, {
			departedFrom: mailboxId,
			isErase,
			soughtBefore: unproven.slice(at, at + MAILS_PER_SECOND_LOOK),
			isMoreLeft:
				isMoreLeft &&
				(!isAnswered || isSourceGone) &&
				at + MAILS_PER_SECOND_LOOK >= unproven.length,
		});
	}
	if (found.length > FOLLOWS_PER_SEARCH) isMoreLeft = true;
	const followedTo = new Set<string>();
	try {
		for (const mail of found.slice(0, FOLLOWS_PER_SEARCH)) {
			const end = await follow(mail, ctx, account, ask);
			if (end === "Busy") isMoreLeft = true;
			if (end !== "Followed") continue;
			count.found += 1;
			if (mail.mailbox) followedTo.add(mail.mailbox.mailboxId);
		}
	} finally {
		// A sync of such a folder that met the lock was skipped.
		for (const foundIn of followedTo) {
			await emitMailboxResync(emitFrom(ctx), {
				accountId,
				mailboxId: foundIn,
			});
		}
	}
	log.info(
		{
			metric: "departed_mail",
			accountId,
			mailboxId,
			sought: rows.size,
			...count,
			isMoreLeft,
		},
		"Search for departed mail ended; the rows of mail that no folder holds were removed",
	);
	if (isAnotherLookDue) {
		throw new Error(
			`No folder shows some mail that left ${mailboxId}; asking once more before its rows go`,
		);
	}
	if (isSourceGone) {
		// No round of the folder can find the rest. A search that wrote nothing would
		// only be repeated, so the next folder sync asks for that one.
		const written = Object.values(count).some((some) => some > 0);
		if (isMoreLeft && written && unproven.length === 0) {
			await requestSearch(emitFrom(ctx), account, messageId, {
				departedFrom: mailboxId,
			});
		} else if (unproven.length === 0) {
			await endSearch();
		}
	} else if (isMoreLeft && isAnswered) {
		await emitMailboxResync(emitFrom(ctx), { accountId, mailboxId });
	}
	const isOwnUnproven = unproven.some(
		({ messageId, uid }) =>
			messageId === givenBack?.messageId && uid === givenBack.uid,
	);
	return isAnswered && !isOwnUnproven;
};

const hasLabels = async (
	{ client }: ProcessContext,
	{ messageId }: RowPlacement,
): Promise<boolean> =>
	(await client.messageLabel.listByMessageId(messageId)).length > 0;

/** Whether an invitation in the mail was answered, which the server doesn't know. */
const hasAnswer = async (
	{ client }: ProcessContext,
	{ accountConfigId }: AccountItem,
	{ messageId }: RowPlacement,
): Promise<boolean> =>
	(
		await client.calendarSuggestion.listByMessage(accountConfigId, messageId)
	).some(({ state }) => state !== CalendarSuggestionState.Pending);

/**
 * Whether another row lists a copy. The copy may be this mail, listed before it
 * left its folder, and it doesn't have the labels or answers of this row. The store is
 * asked, because the server's search may not show the copy yet.
 */
const isCopyListed = async (
	{ client }: ProcessContext,
	{ accountId, accountConfigId }: AccountItem,
	{ messageId }: RowPlacement,
): Promise<boolean> => {
	const candidates = (dates: number[], ids: string[]) =>
		client.message.listIdentityCandidates(
			accountConfigId,
			accountId,
			dates,
			ids,
		);
	const [own] = await candidates([], [messageId]);
	if (own?.sentDate === undefined) return true;
	return (await candidates([own.sentDate], [])).some(
		(other) =>
			other.messageId !== messageId &&
			other.status !== MessageStatus.deleted &&
			!other.folderIsGone &&
			couldBeSameMail(other, own),
	);
};

type Found = Extract<Whereabouts, { kind: "Found" }> & {
	row: RowPlacement;
	mail: SoughtMail;
};

/**
 * Lets a row follow its mail. `Changed` when the row did so meanwhile. `Busy` when
 * the folder is being synced: that sync can follow the mail itself, and otherwise
 * the next round of the folder it left asks again.
 */
const follow = async (
	{ row, mail, fullPath, mailbox: foundMailbox, read }: Found,
	ctx: ProcessContext,
	account: AccountItem,
	ask: AskServer,
): Promise<"Followed" | "Changed" | "Busy"> => {
	const { mailbox: mailboxService } = ctx.client;
	const { accountId } = account;
	const { messageId } = row;
	const emit = emitFrom(ctx);

	if (!foundMailbox) {
		await emit({ type: "SYNC_MAILBOXES", accountId });
		throw new Error(
			`Message ${messageId} is in a folder without a row; trying again after a folder sync`,
		);
	}
	const foundIn = foundMailbox.mailboxId;

	// Sync writes under the same lock, and so do two searches: asked again inside
	// it, a mail that another row took meanwhile is no longer an answer.
	const underLock = async (): Promise<boolean> => {
		const mailbox = await mailboxService.get(accountId, foundIn);
		if (isFolderMutationInFlight(mailbox)) {
			throw new Error(`Folder ${foundIn} is being changed; trying again`);
		}
		return ask(async (connection) => {
			const guarded = guardConnectionCursor(
				connection,
				{ mailboxService },
				accountId,
				mailbox,
			);
			await guarded.openBox(fullPath, true, true);
			const now = await mail.find(guarded, mailbox, read);
			if (now.kind !== "Found") {
				throw new Error(
					`Message ${messageId} left folder ${foundIn} during the search; trying again`,
				);
			}
			return messageSyncServiceFor(ctx, account, guarded).followMove(
				account,
				mailbox,
				row,
				now.uid,
			);
		});
	};
	const { executed, result: hasFollowed } =
		await ctx.client.mailboxLock.withMailboxLock(
			foundIn,
			"SYNC_MESSAGES",
			accountId,
			underLock,
		);
	if (!executed) {
		// No round asks for a row that was given back, so its job tries again.
		if (!isGivenBack(row)) return "Busy";
		throw new Error(`Folder ${foundIn} is being synced; trying again`);
	}
	if (!hasFollowed) return "Changed";

	const [followed] = await ctx.client.message.get([messageId]);
	if (followed && !followed.bodyStorageKey) {
		const event: Omit<SyncMessageBodyEvent, "eventId" | "timestamp"> = {
			type: "SYNC_MESSAGE_BODY",
			accountId,
			mailboxId: foundIn,
			messageIds: [messageId],
		};
		await emit(event);
	}
	return "Followed";
};
