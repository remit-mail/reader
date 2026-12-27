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
	UpdateAccountInput,
} from "@remit/data-ports";
import { AccountRemovedError } from "@remit/data-ports/errors";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";
import {
	ConnectionState,
	MailboxSyncStatus,
	SyncPhase,
	SyncWarningStage,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	type AdoptLabelFolderDeps,
	MailboxQueueService,
	MailboxSyncService,
	type MailCredentials,
	type RemitRootDeps,
	reconcileRemitFolders,
	shownConnection,
	standardMailboxManagement,
	TEXT_IS_LATE_AFTER_MS,
} from "@remit/mailbox-service";
import pMap from "p-map";
import {
	isAccountDeleted,
	isMailSyncDisabled,
	isUnsyncableHost,
	stopWhenRemoved,
} from "../account-check.js";
import type { ConnectionPool } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { type EmitEvent, emitFrom, SYNC_MESSAGES_PENDING } from "../emit.js";
import type {
	SyncMailboxesEvent,
	SyncMessageBodyEvent,
	SyncMessagesEvent,
} from "../events.js";
import { isStale } from "../freshness.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { FLAG_PUSH_TIME_LIMIT_MS } from "./flag-push.js";
import { giveBackMailWaitingIn } from "./give-back-waiting.js";
import { createImportedFolder } from "./imported-folder.js";
import { moveAppointmentLabels } from "./mailbox-management.js";
import { orderMailboxesForSync } from "./mailbox-sync-order.js";
import { emitMailboxResync } from "./message-move.js";

const EVENT_EMIT_CONCURRENCY = 20;

// Bounds concurrent SQS sends while re-arming stuck flag-push markers —
// markers are expected to be few, but never unbounded (coding-standards.md).
const FLAG_PUSH_DRAIN_CONCURRENCY = 5;

type RemitFolderDeps = RemitRootDeps & AdoptLabelFolderDeps;

export const syncMailboxes = async (
	event: SyncMailboxesEvent,
	ctx: ProcessContext,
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

	if (isMailSyncDisabled(account, log) || isUnsyncableHost(account, log)) {
		await accountService.update(accountId, {
			syncPhase: SyncPhase.complete,
			syncRequestedAt: event.timestamp,
		});
		return;
	}

	if (
		!event.explicitRequest &&
		!isStale(account.lastSyncAt, Date.now(), ctx.config.mailboxFreshnessMs)
	) {
		log.debug(
			{ accountId, lastSyncAt: account.lastSyncAt },
			"Skipped a side-effect sync of a freshly synced account",
		);
		return;
	}

	const stop = stopWhenRemoved(accountService, account);
	const folderQueue = new MailboxQueueService({
		mailboxService,
		enqueue: standardMailboxManagement(queues.mailboxManagement),
		logger: log,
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
				await askForMissingTexts(ctx, account, stop);
			} catch (err) {
				if (err instanceof AccountRemovedError) throw err;
				const message = err instanceof Error ? err.message : String(err);
				await accountService.update(accountId, {
					syncPhase: SyncPhase.error,
					syncRequestedAt: event.timestamp,
					lastError: message,
				});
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
	{
		mailboxFreshnessMs: freshnessMs,
		folderChangeOutlivesMs,
	}: ProcessContext["config"],
	stop: () => Promise<void>,
): Promise<void> => {
	const { accountId } = account;
	const { flagPush, flagPushQueue, envelope, mailboxLock } = client;

	const repairMailboxIds = new Set(
		await envelope.listStructureRefetchMailboxIds(),
	);

	const gone = await mailboxService.findBySyncStatus(
		accountId,
		MailboxSyncStatus.gone,
	);
	const borrowed = pool.borrow(account, credentials);
	const { unsyncedMailboxIds, ...result } = await (async () => {
		const connection = await borrowed.getConnection();

		await accountService.markAuthenticated(accountId);
		await wakeOwedFlagPushes({ flagPush, flagPushQueue }, account, log);

		await accountService.update(accountId, {
			syncPhase: SyncPhase.discovering_mailboxes,
			syncRequestedAt: event.timestamp,
		});

		const mailboxSyncService = new MailboxSyncService(
			mailboxService,
			mailboxSpecialUseService,
			client.message,
			log,
		);

		return mailboxSyncService.syncMailboxes(
			{ accountId },
			connection,
			repairMailboxIds,
			stop,
			({ mailboxId }) => giveBackMailWaitingIn(client, log, account, mailboxId),
			(renamed) =>
				moveAppointmentLabels(client.accountSetting, account, renamed, log),
			event.timestamp - folderChangeOutlivesMs,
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
	// only a folder it found something new in, or one with a queued structure
	// repair, gets a job. A side-effect trigger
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
		if (isLeftDue || result.isNewFolderRefused) return;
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

/**
 * Wake the worker again for the flag pushes the server doesn't have yet: the wake-
 * up never reached the queue or got lost from it, or a worker picked it up and
 * could not settle it. This runs once the server answered, so changes don't pile
 * up in the queue while it is away. Rounds that wait behind each other can send
 * one change more than once, and the later jobs then find it done. Whether a
 * change is too old to go out is for the job to decide, which has the mail at
 * hand. The round does it rather than message sync, because an unchanged folder
 * skips message sync.
 */
const wakeOwedFlagPushes = async (
	{
		flagPush,
		flagPushQueue,
	}: Pick<ProcessContext["client"], "flagPush" | "flagPushQueue">,
	account: AccountItem,
	log: Logger,
): Promise<void> => {
	const { accountId } = account;
	const owed = await flagPush.listUnqueuedByAccountId(
		accountId,
		Date.now() - FLAG_PUSH_TIME_LIMIT_MS.afterMade,
	);
	if (owed.length === 0) return;

	log.info(
		{ accountId, count: owed.length },
		"Found flag-push marker(s) the server does not have yet; sending them again",
	);

	const followedUntil = followedUntilOf(account);
	await pMap(owed, (marker) => flagPushQueue.wake(marker, followedUntil), {
		concurrency: FLAG_PUSH_DRAIN_CONCURRENCY,
	});
};

/**
 * When the round before this one was asked for, if it got to its end. It asked every
 * folder for news after that time, and synced the ones that had some. The account is
 * from before this round changes it. A round that asks no folder, because the account
 * doesn't sync, says that it is complete too, and leaves `lastSyncAt`.
 */
const followedUntilOf = ({
	syncPhase,
	syncRequestedAt = 0,
	lastSyncAt = 0,
}: AccountItem): number | undefined =>
	syncPhase === SyncPhase.complete && lastSyncAt >= syncRequestedAt
		? syncRequestedAt
		: undefined;

/**
 * Ask once more for the texts that are still missing long after their mail came in.
 * The job that came with such a mail is over. The warning is started over before the
 * job is sent. A warning that began that late and has a failed round says that this
 * mail was asked for, whatever other jobs failed on it. The round does it rather than
 * message sync, because an unchanged folder skips message sync.
 */
const askForMissingTexts = async (
	ctx: ProcessContext,
	{ accountConfigId, accountId }: AccountItem,
	stop: () => Promise<void>,
): Promise<void> => {
	const { client, config, log } = ctx;
	const mails = await client.message.listWithoutText(
		{ accountConfigId, accountId },
		{ lateAfterMs: TEXT_IS_LATE_AFTER_MS, limit: config.bodyBatchSize },
	);
	if (mails.length === 0) return;

	log.info(
		{ accountId, count: mails.length },
		"Found mail that is still without its text; asking for it once more",
	);
	await stop();
	await client.syncWarning.claimRetry(
		mails.map(({ mailboxId, uidValidity, uid }) => ({
			accountConfigId,
			accountId,
			mailboxId,
			uidValidity,
			uid,
			stage: SyncWarningStage.Body,
		})),
		Date.now() - TEXT_IS_LATE_AFTER_MS,
	);
	const emit = emitFrom(ctx);
	for (const mailboxId of new Set(mails.map((mail) => mail.mailboxId))) {
		const inFolder = mails.filter((mail) => mail.mailboxId === mailboxId);
		const event: Omit<SyncMessageBodyEvent, "eventId" | "timestamp"> = {
			type: "SYNC_MESSAGE_BODY",
			accountId,
			mailboxId,
			messageIds: inFolder.map(({ messageId }) => messageId),
			messages: inFolder.map(({ messageId, uid }) => ({ messageId, uid })),
		};
		await emit(event);
	}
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
