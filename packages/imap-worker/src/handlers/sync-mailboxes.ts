import { writeFolderRoleAppointment } from "@remit/backend/folder-role-appointments";
import {
	bindImportedFolders,
	type ConfigBinderDeps,
	disableFiltersMissingFolders,
} from "@remit/config-transfer";
import type {
	AccountItem,
	IAccountRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	MailboxItem,
	ServerPlace,
	UpdateAccountInput,
} from "@remit/data-ports";
import { isSyncStopped } from "@remit/data-ports/errors";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";
import {
	ConnectionState,
	MailboxSyncStatus,
	SyncPhase,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	type AdoptLabelFolderDeps,
	findOtherMarks,
	LOST_AFTER_MILLIS,
	MailboxQueueService,
	MailboxSyncService,
	MailConnectionError,
	type MailCredentials,
	type RemitRootDeps,
	readSyncChoice,
	reconcileRemitFolders,
	shownConnection,
	standardMailboxManagement,
} from "@remit/mailbox-service";
import pMap from "p-map";
import {
	isAccountDeleted,
	isMailSyncDisabled,
	isUnsyncableHost,
	stopWhenOff,
} from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ConnectionPool } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { type EmitEvent, emitFrom, SYNC_MESSAGES_PENDING } from "../emit.js";
import type { SyncMailboxesEvent, SyncMessagesEvent } from "../events.js";
import { isStale } from "../freshness.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { emitMailboxResync } from "./emit-resync.js";
import { createImportedFolder } from "./imported-folder.js";
import { foldersToEmpty, hearFromServer } from "./mail-off.js";
import { moveAppointmentLabels } from "./mailbox-management.js";
import { orderMailboxesForSync } from "./mailbox-sync-order.js";
import { askForOldTexts } from "./old-texts.js";

const EVENT_EMIT_CONCURRENCY = 20;

type RemitFolderDeps = RemitRootDeps & AdoptLabelFolderDeps;

export const syncMailboxes = async (
	event: SyncMailboxesEvent,
	ctx: ProcessContext,
	receiveCount = 1,
): Promise<void> => {
	const { client, log, queues } = ctx;
	const {
		account: accountService,
		mailbox: mailboxService,
		mailboxSpecialUse: mailboxSpecialUseService,
		secrets,
	} = client;

	const { accountId } = event;
	log.info({ event: event.type, accountId }, "Handling event");

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}

	if (isAccountDeleted(account, log)) {
		return;
	}

	const isMailOff = isMailSyncDisabled(account, log);
	const toEmpty = isMailOff
		? await foldersToEmpty(mailboxService, account)
		: [];
	if ((isMailOff && toEmpty.length === 0) || isUnsyncableHost(account, log)) {
		await accountService.update(accountId, {
			syncPhase: SyncPhase.complete,
			syncRequestedAt: event.timestamp,
		});
		return;
	}

	if (
		!isMailOff &&
		!event.explicitRequest &&
		!isStale(account.lastSyncAt, Date.now(), ctx.config.mailboxFreshnessMs)
	) {
		log.debug(
			{ accountId, lastSyncAt: account.lastSyncAt },
			"Skipped a side-effect sync of a freshly synced account",
		);
		return;
	}

	const stop = stopWhenOff(accountService, account);
	const folderQueue = new MailboxQueueService({
		mailboxService,
		messageService: client.message,
		enqueue: standardMailboxManagement(queues.mailboxManagement),
	});
	const mailboxQueue: RemitFolderDeps["mailboxQueue"] = {
		createMailbox: async (...args) => {
			await stop();
			return folderQueue.createMailbox(...args);
		},
	};
	const remitFolders: RemitFolderDeps = {
		mailbox: mailboxService,
		mailboxQueue,
		label: client.label,
		labelMailbox: client.labelMailbox,
		log,
	};
	const binder: ConfigBinderDeps = {
		repositories: client,
		appointFolderRole: (configId, owner, role, mailboxId, lastKnownPath) =>
			writeFolderRoleAppointment(
				client.accountSetting,
				configId,
				owner,
				role as CanonicalMailboxRoleValue,
				mailboxId,
				lastKnownPath,
			),
		createFolder: createImportedFolder(mailboxService, mailboxQueue),
	};

	const ran = await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			try {
				if (isMailOff) {
					await emptyFolders(ctx, account, credentials, toEmpty);
					await accountService.update(accountId, {
						syncPhase: SyncPhase.complete,
						syncRequestedAt: event.timestamp,
					});
					return;
				}
				await syncMailboxesForAccount(
					event,
					account,
					credentials,
					mailboxService,
					mailboxSpecialUseService,
					accountService,
					binder,
					remitFolders,
					client,
					log,
					emitFrom(ctx),
					ctx.pool,
					ctx.config,
					stop,
				);
				await askForOldTexts(ctx, accountId);
			} catch (err) {
				if (isSyncStopped(err)) throw err;
				// The queue tries a failed round again, and that often works, so a first
				// failure is not in the status yet. A refused password is refused again.
				const isRefused =
					err instanceof MailConnectionError && err.kind === "auth";
				if (receiveCount > 1 || isRefused) {
					const message = err instanceof Error ? err.message : String(err);
					await accountService.update(accountId, {
						syncPhase: SyncPhase.error,
						syncRequestedAt: event.timestamp,
						lastError: message,
					});
				}
				throw err;
			}
		},
	);
	if (!ran) {
		// An account that waits for its password has nothing to sync, and its
		// connection state says so. That is no failed sync.
		await accountService.update(accountId, {
			syncPhase:
				shownConnection(account).connectionState ===
				ConnectionState.CredentialsMissing
					? SyncPhase.complete
					: SyncPhase.error,
			syncRequestedAt: event.timestamp,
		});
	}
};

/** Has the folders of an account with its mail off give up their mail, a job for each. */
const emptyFolders = async (
	ctx: ProcessContext,
	account: AccountItem,
	credentials: MailCredentials,
	mailboxIds: readonly string[],
): Promise<void> => {
	const { client, log } = ctx;
	const { accountId } = account;
	const borrowed = ctx.pool.borrow(account, credentials);
	await hearFromServer(borrowed).finally(() => borrowed.release());
	await client.account.markAuthenticated(accountId);
	await putBackLostFlagChanges(client, account, log);
	const emit = emitFrom(ctx);
	for (const mailboxId of mailboxIds) {
		await emitMailboxResync(emit, { accountId, mailboxId });
	}
};

const syncMailboxesForAccount = async (
	event: SyncMailboxesEvent,
	account: AccountItem,
	credentials: MailCredentials,
	mailboxService: IMailboxRepository,
	mailboxSpecialUseService: IMailboxSpecialUseRepository,
	accountService: IAccountRepository,
	binder: ConfigBinderDeps,
	remitFolders: RemitFolderDeps,
	client: ProcessContext["client"],
	log: Logger,
	emit: EmitEvent,
	pool: ConnectionPool,
	{ mailboxFreshnessMs: freshnessMs }: ProcessContext["config"],
	stop: () => Promise<void>,
): Promise<void> => {
	const { accountId } = account;
	const { mailboxLock } = client;

	const gone = await mailboxService.findBySyncStatus(
		accountId,
		MailboxSyncStatus.gone,
	);
	const borrowed = pool.borrow(account, credentials);
	const { unsyncedMailboxIds, ...result } = await (async () => {
		const connection = await borrowed.getConnection();

		await accountService.markAuthenticated(accountId);
		await putBackLostFlagChanges(client, account, log);

		await accountService.update(accountId, {
			syncPhase: SyncPhase.discovering_mailboxes,
			syncRequestedAt: event.timestamp,
		});

		const { from } = await readSyncChoice(client.accountSetting, account);
		const { accountConfigId } = account;
		// Read once for all folders, and only where a folder has no change counter.
		let starred: Promise<Map<string, ServerPlace[]>> | undefined;
		const starredIn = async (mailboxId: string): Promise<Set<number>> => {
			starred ??= client.message
				.listStarredPlaces(accountConfigId)
				.then((places) => Map.groupBy(places, (place) => place.mailboxId));
			const places = (await starred).get(mailboxId) ?? [];
			return new Set(places.map(({ uid }) => uid));
		};
		const mailboxSyncService = new MailboxSyncService(
			mailboxService,
			mailboxSpecialUseService,
			log,
			from === undefined
				? undefined
				: {
						countUnread: (mailboxId) => client.message.countUnread(mailboxId),
						hasMailToLetGo: (mailboxId) =>
							client.message.hasMailToLetGo(mailboxId, from),
					},
			async (folders, mailbox) => {
				const others = await findOtherMarks(
					folders,
					client.message,
					accountConfigId,
					mailbox,
					await starredIn(mailbox.mailboxId),
					from,
					1,
				);
				return others.length > 0;
			},
		);

		return mailboxSyncService.syncMailboxes(
			{ accountId },
			connection,
			stop,
			(renamed) =>
				moveAppointmentLabels(client.accountSetting, account, renamed, log),
		);
	})().finally(() => borrowed.release());

	// The sweep can take long. A mailbox that was imported again meanwhile has the
	// same id, and must not get the state of this round.
	await stop();

	log.info({ result }, "Mailbox sync complete");

	// The folder list this account holds is now known, which is the one thing a
	// configuration import could not know when it ran: every folder in a file is
	// named by IMAP path, and the ids are minted here. Binding what is bindable
	// belongs at exactly this point, and is idempotent, so a later discovery
	// simply finds nothing left to do.
	const bound = await bindImportedFolders(
		binder,
		account.accountConfigId,
		account,
	);
	if (Object.values(bound).some((count) => count > 0)) {
		log.info({ accountId, ...bound }, "Bound imported folder references");
	}

	const disabled = await disableFiltersMissingFolders(
		binder.repositories,
		account.accountConfigId,
	);
	if (disabled > 0) {
		log.warn(
			{ accountId, disabled },
			"Disabled filters whose move folder no longer exists",
		);
	}

	const stored = await mailboxService.listAllByAccount(accountId);
	// A folder whose STATUS the server refused has nothing message sync could
	// read; its row says so, and the next mailbox sync retries it.
	const allMailboxes = collectAllMailboxes(
		stored.filter((mailbox) => !mailbox.statusRefused),
	);

	const adopted = await reconcileRemitFolders(remitFolders, account, stored);
	if (adopted.length > 0) {
		log.info(
			{ accountId, adopted: adopted.length },
			"Mapped label folders under the remit root",
		);
	}

	// The STATUS sweep above already asked the server about every folder, so
	// only a folder it found something new in gets a job. A side-effect trigger
	// also skips mailboxes synced inside the freshness window; a sync asked for
	// by name skips that gate, or a refresh right after a side-effect sync would
	// do nothing (issue #37).
	const now = Date.now();
	const unsynced = new Set(unsyncedMailboxIds);
	// A folder whose job from an earlier round has not started is outstanding in
	// this one too: that job counts towards this round when it completes. The
	// emit below queues no second job for it.
	const queuedAlready = new Set(
		(await mailboxLock.listByAccount(accountId))
			.filter(
				(lock) =>
					lock.eventName === SYNC_MESSAGES_PENDING &&
					lock.ttl >= Math.floor(now / 1000),
			)
			.map((lock) => lock.mailboxId),
	);
	const mailboxes = allMailboxes.filter(
		(mailbox) =>
			queuedAlready.has(mailbox.mailboxId) ||
			(unsynced.has(mailbox.mailboxId) &&
				(event.explicitRequest ||
					isStale(mailbox.lastMessageSyncAt, now, freshnessMs))),
	);

	const skipped = allMailboxes.length - mailboxes.length;
	if (skipped > 0) {
		log.info({ accountId, skipped }, "Skipped mailboxes with nothing to sync");
	}

	// The other folders come first, because a mail that moved takes its row along. A
	// folder with news that got no job can still have some of it, and so can a new one
	// that the server refused.
	const syncGoneFolders = async (): Promise<void> => {
		const queued = new Set(mailboxes.map(({ mailboxId }) => mailboxId));
		const isLeftDue = allMailboxes.some(
			({ mailboxId }) => unsynced.has(mailboxId) && !queued.has(mailboxId),
		);
		if (isLeftDue || result.isNewFolderUnread) return;
		for (const { mailboxId } of gone) {
			await emitMailboxResync(emit, { accountId, mailboxId });
		}
	};

	// One write begins the round and sets its count. A folder that is done between
	// two writes would count towards the new round, and the reset would lose it.
	const beginRound = async (
		progress: Pick<
			UpdateAccountInput,
			"syncPhase" | "mailboxCountTotal" | "mailboxCountSynced"
		>,
	): Promise<number> => {
		await stop();
		const lastSyncAt = Date.now();
		await accountService.update(accountId, { ...progress, lastSyncAt });
		return lastSyncAt;
	};

	if (allMailboxes.length === 0) {
		log.info({ accountId }, "No mailboxes to sync messages for");
		await beginRound({
			syncPhase: SyncPhase.complete,
			mailboxCountTotal: 0,
			mailboxCountSynced: 0,
		});
		return;
	}

	if (mailboxes.length === 0) {
		log.info({ accountId }, "No mailbox changed; nothing to sync");
		await beginRound({
			syncPhase: SyncPhase.complete,
			mailboxCountTotal: allMailboxes.length,
			mailboxCountSynced: allMailboxes.length,
		});
		await syncGoneFolders();
		return;
	}

	log.info(
		{ accountId, count: mailboxes.length },
		"Emitting SYNC_MESSAGES events",
	);

	// Phase transition. Only the enqueued mailboxes emit a completion, so the
	// gated ones are pre-credited — otherwise synced could never reach total.
	//
	// The counter is progress through THIS round, not a lifetime total: a new
	// round restarts it, which is why it can read lower than a moment ago while
	// a previous round is still draining. The same write stamps
	// `account.lastSyncAt`, and the per-mailbox completion guard in
	// sync-messages.ts keys off exactly that stamp — so a job still in flight from
	// the previous round leaves its mailbox to the new round's own job, and each
	// mailbox counts at most once per round.
	const inboxEnqueued = mailboxes.some(
		(m) => m.fullPath.toUpperCase() === "INBOX",
	);
	const roundStartedAt = await beginRound({
		syncPhase: inboxEnqueued
			? SyncPhase.syncing_inbox
			: SyncPhase.syncing_others,
		mailboxCountTotal: allMailboxes.length,
		mailboxCountSynced: skipped,
	});

	// The folders counted above carry the stamp a job leaves when it counts one, so
	// a job that still comes for them in this round doesn't count them again. The
	// stamp comes after the round's own write: a folder job that ends in between
	// then at most counts twice, and never leaves the round waiting.
	const enqueued = new Set(mailboxes.map(({ mailboxId }) => mailboxId));
	await mailboxService.stampCounted(
		accountId,
		allMailboxes
			.map(({ mailboxId }) => mailboxId)
			.filter((mailboxId) => !enqueued.has(mailboxId)),
		roundStartedAt,
	);

	await emitSyncMessagesEvents(accountId, mailboxes, emit);
	await syncGoneFolders();
};

/** Sync leaves a flag alone while its change waits, so a change without a job would stay for good. */
const putBackLostFlagChanges = async (
	client: ProcessContext["client"],
	account: AccountItem & { accountConfigId: string },
	log: Logger,
): Promise<void> => {
	const waiting = await client.flagPush.listByAccountId(account.accountId);
	const lost = waiting.filter(
		({ createdAt }) => createdAt < Date.now() - LOST_AFTER_MILLIS,
	);
	if (lost.length === 0) return;

	log.warn({ count: lost.length }, "Putting back flag changes without a job");
	for (const change of lost) await client.flagQueue.putBack(change);
	await tellChangeUndone(client, account);
};

type SyncMessagesInput = Omit<SyncMessagesEvent, "eventId" | "timestamp">;

/**
 * Separate INBOX from the rest of the fan-out. `collectAllMailboxes` sorts it
 * first, but sort order alone decides nothing once the emits go out together.
 */
export const splitInboxFirst = <T extends { fullPath: string }>(
	mailboxes: readonly T[],
): { inbox: T | undefined; rest: T[] } => {
	const at = mailboxes.findIndex(
		(mailbox) => mailbox.fullPath.toUpperCase() === "INBOX",
	);
	if (at === -1) return { inbox: undefined, rest: [...mailboxes] };
	return {
		inbox: mailboxes[at],
		rest: mailboxes.filter((_, index) => index !== at),
	};
};

/**
 * Emit INBOX's SYNC_MESSAGES event and wait for it before emitting the rest.
 *
 * Every event of an account shares one FIFO group (`MessageGroupId =
 * accountId`), so the queue serves them strictly in arrival order. Emitting
 * the whole list through `pMap` only bounds concurrency — it races the writes,
 * and INBOX could land behind up to `EVENT_EMIT_CONCURRENCY - 1` other
 * folders. The mail a person pressed refresh for then arrived only after every
 * one of those folders had finished syncing.
 */
export const emitSyncMessagesEvents = async (
	accountId: string,
	mailboxes: readonly { mailboxId: string; fullPath: string }[],
	emit: (event: SyncMessagesInput) => Promise<unknown>,
): Promise<void> => {
	const eventFor = (mailboxId: string): SyncMessagesInput => ({
		type: "SYNC_MESSAGES",
		accountId,
		mailboxId,
	});

	const { inbox, rest } = splitInboxFirst(mailboxes);
	if (inbox) await emit(eventFor(inbox.mailboxId));
	await pMap(rest, ({ mailboxId }) => emit(eventFor(mailboxId)), {
		concurrency: EVENT_EMIT_CONCURRENCY,
	});
};

type MailboxSortEntry = {
	mailboxId: string;
	fullPath: string;
	lastMessageSyncAt: number;
	specialUse?: readonly string[];
};

/**
 * Collect all mailboxes for an account, ordered for sync fan-out by
 * special-use: INBOX first, then Sent/Drafts, then normal folders, with
 * Junk/Spam and Trash last (issue #567). Real mail dispatches ahead of bulk
 * folders so a fresh account fills its inbox before its spam.
 */
const collectAllMailboxes = (
	mailboxes: readonly MailboxItem[],
): MailboxSortEntry[] =>
	orderMailboxesForSync(
		mailboxes.map((mailbox) => ({
			mailboxId: mailbox.mailboxId,
			fullPath: mailbox.fullPath,
			lastMessageSyncAt: mailbox.lastMessageSyncAt,
			specialUse: mailbox.specialUse,
		})),
	);
