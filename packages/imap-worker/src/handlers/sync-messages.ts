import type {
	AccountItem,
	IMailboxRepository,
	MailboxLease,
} from "@remit/data-ports";
import { isSyncStopped, LostLeaseError } from "@remit/data-ports/errors";
import { MailboxSyncStatus, SyncPhase } from "@remit/domain-enums";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import {
	isCursorRebuildNeeded,
	isFolderUnlistedUpstream,
	isMailboxMutationInFlight,
	isOldMail,
	letGoOfMail,
	MailboxCursorPausedError,
	MailConnectionError,
	readSyncChoice,
	type SyncedMessage,
} from "@remit/mailbox-service";
import pMap from "p-map";
import {
	isAccountDeleted,
	isMailSyncDisabled,
	isUnsyncableHost,
} from "../account-check.js";
import type { BorrowedConnection } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { emitFrom, SYNC_MESSAGES_PENDING } from "../emit.js";
import type { SyncMessageBodyEvent, SyncMessagesEvent } from "../events.js";
import { endLostChangesIn } from "../lost-changes.js";
import { messageSyncServiceFor } from "../message-sync-service.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { removeDeparted, removeGoneFolder } from "./departed-mail.js";
import { emitMailboxResync } from "./emit-resync.js";
import { foldersToEmpty, letGoOfFolder } from "./mail-off.js";
import { askForOldTexts } from "./old-texts.js";

const EVENT_EMIT_CONCURRENCY = 10;

/** Slice synced messages into body-sync batches, each one ranged FETCH. */
export const batchSyncedMessages = (
	syncedMessages: SyncedMessage[],
	batchSize: number,
): SyncedMessage[][] => {
	const batches: SyncedMessage[][] = [];
	for (let i = 0; i < syncedMessages.length; i += batchSize) {
		batches.push(syncedMessages.slice(i, i + batchSize));
	}
	return batches;
};

export const syncMessages = async (
	event: SyncMessagesEvent,
	ctx: ProcessContext,
	receiveCount = 1,
): Promise<void> => {
	const { log, pool } = ctx;
	log.info(
		{
			event: event.type,
			accountId: event.accountId,
			mailboxId: event.mailboxId,
		},
		"Handling event",
	);

	const {
		account: accountService,
		mailbox: mailboxService,
		mailboxLock: mailboxLockService,
		secrets,
	} = ctx.client;

	await mailboxLockService.releaseLock(
		event.accountId,
		event.mailboxId,
		SYNC_MESSAGES_PENDING,
		event.eventId,
	);

	const account = await accountService.get(event.accountId);

	if (isAccountDeleted(account, log)) {
		return;
	}

	const isMailOff = isMailSyncDisabled(account, log);
	if (
		isMailOff &&
		!(await foldersToEmpty(mailboxService, account)).includes(event.mailboxId)
	) {
		return;
	}

	// A reserved/never-resolvable IMAP host (RFC 2606) can never connect, so a
	// sync attempt would retry and dead-letter forever. Skip cleanly — ack the
	// event without connecting or throwing.
	if (isUnsyncableHost(account, log.child({ mailboxId: event.mailboxId }))) {
		return;
	}

	// A SYNC_MESSAGES trigger can address a folder a mutation still owns: the
	// fan-out enqueues one for a folder whose own create has not landed yet, a
	// `hasMore` next-batch or a periodic tick outlives a folder the user
	// deleted, and a rename in flight leaves the folder on the server but under
	// the worker that is moving it. Such an event can never succeed on retry,
	// and the account's per-group FIFO ordering lets that one poison message
	// stall the whole account's message pipeline for the full visibility window
	// (issue #287, #339). A folder with a create, rename or delete outstanding
	// is an expected terminal outcome, not an infra failure: ack the event with
	// a WARN. The rename case is conservative rather than necessary — syncing it
	// would be safe — and keeps the guard a single expression.
	//
	// A folder that the server no longer has only gives up its rows.
	const goneFolder = (
		await mailboxService.findBySyncStatus(
			event.accountId,
			MailboxSyncStatus.gone,
		)
	).find(({ mailboxId }) => mailboxId === event.mailboxId);
	if (
		!goneFolder &&
		(await isMailboxMutationInFlight(
			mailboxService,
			event.accountId,
			event.mailboxId,
		))
	) {
		log.warn(
			{
				accountId: event.accountId,
				mailboxId: event.mailboxId,
				eventId: event.eventId,
				event: event.type,
			},
			"Skipping SYNC_MESSAGES: a folder mutation is in flight",
		);
		return;
	}

	// withOAuthLifecycle owns the reauth/ACK contract (skip-if-reauth, resolve
	// credentials, flip on terminal auth failure, rethrow transient). The
	// mailbox lock and the actual sync run inside the wrapper callback.
	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const borrowed = pool.borrow(account, credentials);
			let wasConnected = false;
			// Acquire lock before starting sync operation
			const { executed } = await mailboxLockService.withMailboxLock(
				event.mailboxId,
				"SYNC_MESSAGES",
				event.accountId,
				async (lease) => {
					if (goneFolder && !isMailOff) {
						await borrowed
							.getConnection()
							.then((connection) =>
								removeGoneFolder(
									{ ctx, account, connection, lease },
									goneFolder,
								),
							)
							.finally(() => borrowed.release());
						return;
					}
					try {
						if (isMailOff) {
							await letGoOfFolder(
								ctx,
								account,
								event.mailboxId,
								borrowed,
								lease,
							);
							return;
						}
						await syncMailboxMessages(
							event,
							account,
							borrowed,
							lease,
							ctx,
							() => {
								wasConnected = true;
							},
						);
					} catch (err) {
						// Auth failures are handled by the wrapper, and the stop of an
						// account that is off by the processor — rethrow untouched.
						if (
							isSyncStopped(err) ||
							err instanceof RefreshTokenError ||
							(err instanceof MailConnectionError && err.kind === "auth")
						) {
							throw err;
						}
						// A successor took the lapsed lease and now owns this mailbox's
						// sync, so this round stops without recording an error phase.
						if (err instanceof LostLeaseError) {
							log.warn(
								{
									accountId: event.accountId,
									mailboxId: event.mailboxId,
									eventId: event.eventId,
									error: err.message,
								},
								"Resolving SYNC_MESSAGES: another holder took the lapsed mailbox lock",
							);
							return;
						}
						// The guard above is a check-then-act: a delete asked for while
						// this round was in flight lands inside it, and the round then
						// fails somewhere deeper — on the row (NotFoundError from the
						// service's own re-read) or on the server (the SELECTed folder
						// vanished, so the next command runs against no mailbox). Both are
						// the same expected outcome as an event that arrived after the
						// delete, so they resolve the same way rather than head-of-line
						// blocking the account's FIFO group (issue #339). Recording an
						// error phase is skipped too: the account is healthy, one of its
						// folders is not there.
						//
						// This read only classifies the failure already in hand, so it must
						// never become the failure that is reported. A read that cannot answer
						// leaves the round on the loud path below, with the real error and the
						// state write that goes with it intact.
						//
						// Another mail program can delete the folder too. Its row is still
						// there then, and the next round removes it.
						const folderIsGone =
							isFolderUnlistedUpstream(err) ||
							(await isMailboxMutationInFlight(
								mailboxService,
								event.accountId,
								event.mailboxId,
							).catch(() => false)) ||
							(wasConnected &&
								(await isUnlistedNow(event, mailboxService, borrowed)));
						if (folderIsGone) {
							log.warn(
								{
									accountId: event.accountId,
									mailboxId: event.mailboxId,
									eventId: event.eventId,
									event: event.type,
									error: err instanceof Error ? err.message : String(err),
								},
								"Resolving SYNC_MESSAGES: the folder left the server while the sync was in flight",
							);
							return;
						}
						// Rethrown, so the queue tries again. That often works, so the status
						// says `error` only from the second failure on.
						if (receiveCount > 1) {
							const message = err instanceof Error ? err.message : String(err);
							await accountService.update(event.accountId, {
								syncPhase: SyncPhase.error,
								lastError: message,
							});
						}
						throw err;
					}
				},
			);

			if (!executed) {
				log.info(
					{ mailboxId: event.mailboxId },
					"Sync already in progress, skipping",
				);
			}
		},
	);
};

/**
 * Asks the mail server after a failure whether it still lists the folder. The
 * failure doesn't always say so: Dovecot closes the connection when the folder
 * it has open is deleted, and one that is deleted at this moment is still listed.
 * Only for a sync that had a connection: a server that doesn't answer can take
 * minutes to fail, and a second wait would outlast the job's time on the queue.
 */
const isUnlistedNow = async (
	{ accountId, mailboxId }: SyncMessagesEvent,
	mailboxService: IMailboxRepository,
	borrowed: BorrowedConnection,
): Promise<boolean> => {
	try {
		const { fullPath } = await mailboxService.get(accountId, mailboxId);
		const connection = await borrowed.getConnection();
		await connection.readMailboxStatus(fullPath);
		return false;
	} catch (error) {
		return isFolderUnlistedUpstream(error);
	} finally {
		await borrowed.release();
	}
};

/**
 * Lets go of Remit's copy of mail from before the date of the account. The mail server
 * keeps it.
 *
 * @returns Whether there can be more
 */
const letGoOfOlderMail = async (
	{ client, log }: ProcessContext,
	account: AccountItem,
	mailboxId: string,
	lease: MailboxLease,
	startedAt: number,
): Promise<boolean> => {
	const { from } = await readSyncChoice(client.accountSetting, account);
	if (from === undefined) return false;
	const { letGo, hasMore } = await letGoOfMail(
		client.message,
		lease,
		mailboxId,
		startedAt,
		from,
	);
	if (letGo === 0) return false;
	log.info({ mailboxId, letGo, hasMore }, "Let go of the copy of older mail");
	// The round counted the unread mail before this mail went.
	await client.mailbox.update(account.accountId, mailboxId, {
		unseenCount: await client.message.countUnread(mailboxId),
	});
	return hasMore;
};

/**
 * Sync one batch of messages for a mailbox. Runs under the mailbox lock.
 */
const syncMailboxMessages = async (
	event: SyncMessagesEvent,
	account: AccountItem,
	borrowed: BorrowedConnection,
	lease: MailboxLease,
	ctx: ProcessContext,
	onConnected: () => void,
): Promise<void> => {
	const startedAt = Date.now();
	const { log, metrics, config } = ctx;
	const { account: accountService, mailbox: mailboxService } = ctx.client;
	const emit = emitFrom(ctx);

	// Get the mailbox - it must exist (should have been created by mailbox sync)
	const mailbox = await mailboxService.get(account.accountId, event.mailboxId);
	const mailboxId = mailbox.mailboxId;

	const isInbox = mailbox.fullPath.toUpperCase() === "INBOX";

	// Each event carries messageId+uid pairs so the consumer issues one ranged
	// FETCH per batch without re-resolving UIDs. messageIds stays populated for
	// backward compat.
	//
	// Only new mail gets its jobs here. All accounts share the queue, and the old mail
	// of one folder can fill it for hours.
	const readAt = Math.max(
		mailbox.createdAt,
		mailbox.initialSyncCompletedAt ?? 0,
	);
	const queueBodies = async (messages: SyncedMessage[]): Promise<void> => {
		if (messages.length === 0) return;
		const recent = messages.filter((message) => !isOldMail(message, readAt));
		const batches = batchSyncedMessages(recent, config.bodyBatchSize);
		log.info(
			{
				count: recent.length,
				batches: batches.length,
				old: messages.length - recent.length,
			},
			"Emitting SYNC_MESSAGE_BODY events",
		);
		await pMap(
			batches,
			(batch) => {
				const bodyEvent: Omit<SyncMessageBodyEvent, "eventId" | "timestamp"> = {
					type: "SYNC_MESSAGE_BODY",
					accountId: event.accountId,
					mailboxId,
					messageIds: batch.map((m) => m.messageId),
					messages: batch.map((m) => ({ messageId: m.messageId, uid: m.uid })),
					...(mailbox.highWaterMarkUid > 0 && {
						newFromUid: mailbox.highWaterMarkUid + 1,
					}),
				};
				return emit(bodyEvent);
			},
			{ concurrency: EVENT_EMIT_CONCURRENCY },
		);
		if (recent.length < messages.length) {
			await askForOldTexts(ctx, account.accountId);
		}
		// The cursor moves next. A round that lost its lease while it waited for the
		// queue must not write over the cursor of the round that took over.
		await lease.renew();
	};

	const result = await (async () => {
		const connection = await borrowed.getConnection();
		onConnected();
		const round = await messageSyncServiceFor(
			ctx,
			account,
			connection,
		).syncMessages(
			mailboxId,
			account.accountId,
			account.accountConfigId,
			queueBodies,
			config.headerBatchSize,
		);
		if (round.hasMore) return round;
		await removeDeparted(
			{ ctx, account, connection, lease },
			mailboxId,
			event.missed,
		).catch(async (error: unknown) => {
			if (!(error instanceof MailboxCursorPausedError)) throw error;
			// The next folder sync looks again, once the renumbered folder is read.
			await mailboxService.update(account.accountId, mailboxId, { uidNext: 1 });
		});
		return round;
	})().finally(() => borrowed.release());
	await lease.renew();
	if (isCursorRebuildNeeded(mailbox.cursorState)) {
		await endLostChangesIn(
			{ client: ctx.client, queue: ctx.queues.mailboxes },
			account,
			[mailboxId],
			Date.now(),
		);
	}
	log.info(
		{
			syncedCount: result.syncedCount,
			hasMore: result.hasMore,
			remainingCount: result.remainingCount,
		},
		"Message sync batch complete",
	);

	// A stalled cursor is the one failure on this path that produces no error:
	// unapplicable messages are caught and held back, so the round returns
	// normally, the SQS record is deleted, and neither redrive nor the DLQ ever
	// engages. Without this counter the mailbox stops syncing behind a worker
	// that looks healthy. Per-mailbox detail is in the accompanying ERROR log.
	if (result.cursorStalled) {
		metrics.imapFailure("SYNC_MESSAGES_CURSOR_STALLED", "other", 1);
	}

	// A round that moved nothing would only be repeated, so the rest waits for the
	// next sync. The mailbox is not drained and does not count as synced.
	if (result.hasMore && result.cursorStalled) return;

	// If there are more messages to sync, emit another SYNC_MESSAGES event
	if (result.hasMore) {
		log.info(
			{ remainingCount: result.remainingCount },
			"Emitting SYNC_MESSAGES event for next batch",
		);

		const nextSyncEvent: Omit<SyncMessagesEvent, "eventId" | "timestamp"> = {
			type: "SYNC_MESSAGES",
			accountId: event.accountId,
			mailboxId,
			missed: event.missed,
		};
		await emit(nextSyncEvent);
		return;
	}

	if (await letGoOfOlderMail(ctx, account, mailboxId, lease, startedAt)) {
		await emitMailboxResync(emit, { accountId: event.accountId, mailboxId });
		return;
	}

	// Mailbox drained. Record the per-mailbox completion marker (used by the
	// sync-status endpoint to derive the per-mailbox phase), and count it
	// towards mailboxCountSynced — but only once per sync round, so that
	// duplicate / no-op SYNC_MESSAGES completions don't inflate the counter.
	// The mailbox lock serializes completions per mailbox. A round stamps the
	// folders it counts itself without that lock, so the row is read again here.
	const finishedAt = Date.now();
	const currentAccount = await accountService.get(event.accountId);
	const roundStartedAt = currentAccount.lastSyncAt ?? 0;
	const { initialSyncCompletedAt: previousCompletedAt = 0 } =
		await mailboxService.get(account.accountId, mailboxId);

	const firstCompletionThisRound =
		previousCompletedAt === 0 || previousCompletedAt < roundStartedAt;

	// A round that began while this job ran asked for this folder, unless it
	// counted it as done already, and then its own job is still to come and counts
	// it. So the folder is marked as done just before the round, which leaves it
	// for that job.
	if (
		firstCompletionThisRound &&
		roundStartedAt !== (account.lastSyncAt ?? 0)
	) {
		const doneAt = roundStartedAt - 1;
		await mailboxService.update(account.accountId, mailboxId, {
			lastMessageSyncAt: doneAt,
			initialSyncCompletedAt: doneAt,
		});
		log.info({ mailboxId }, "A new round began, leaving the count to its job");
		return;
	}

	// A round can still begin after the read above. A job that doesn't count its
	// folder marks it with the time before the read, so that such a round's own job
	// counts it.
	await mailboxService.update(account.accountId, mailboxId, {
		initialSyncCompletedAt: firstCompletionThisRound ? Date.now() : finishedAt,
	});

	if (!firstCompletionThisRound) {
		log.info(
			{ mailboxId },
			"Mailbox already counted as synced this round, skipping increment",
		);
		return;
	}

	if (isInbox && currentAccount.syncPhase === SyncPhase.syncing_inbox) {
		// INBOX is drained; advance to syncing_others
		await accountService.update(event.accountId, {
			syncPhase: SyncPhase.syncing_others,
		});
	}

	// Atomically increment mailboxCountSynced; transitions to complete when all done
	await accountService.incrementMailboxSynced(event.accountId);
};
