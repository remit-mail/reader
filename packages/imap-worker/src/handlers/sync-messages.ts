import type {
	AccountItem,
	IAccountRepository,
	IMailboxRepository,
	IMessageRepository,
	MailboxLease,
} from "@remit/data-ports";
import { AccountRemovedError, LostLeaseError } from "@remit/data-ports/errors";
import { SyncPhase } from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import {
	departedOf,
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isFolderUnlistedUpstream,
	isMailboxMutationInFlight,
	MailConnectionError,
	type MessageSyncService,
	type SyncedMessage,
	unlistedRowsOf,
} from "@remit/mailbox-service";
import pMap from "p-map";
import {
	isAccountDeleted,
	isMailSyncDisabled,
	isUnsyncableHost,
} from "../account-check.js";
import type { BorrowedConnection } from "../connection-pool.js";
import type {
	ImapWorkerConfig,
	ProcessContext,
	WorkerMetrics,
} from "../context.js";
import { type EmitEvent, emitFrom, SYNC_MESSAGES_PENDING } from "../emit.js";
import type { SyncMessageBodyEvent, SyncMessagesEvent } from "../events.js";
import { messageSyncServiceFor } from "../message-sync-service.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { requestSearch } from "./departed-message.js";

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
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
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

	if (isMailSyncDisabled(account, log)) {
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
	// would be safe — and keeps the guard a single expression (D12).
	if (
		await isMailboxMutationInFlight(
			mailboxService,
			event.accountId,
			event.mailboxId,
		)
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
					try {
						await syncMailboxMessages(
							event,
							account,
							borrowed,
							lease,
							{
								accountService,
								mailboxService,
								messageService: ctx.client.message,
								syncServiceFor: (connection) => {
									wasConnected = true;
									return messageSyncServiceFor(ctx, account, connection);
								},
								emit: emitFrom(ctx),
								metrics,
								config,
							},
							log,
						);
					} catch (err) {
						// Auth failures are handled by the wrapper, and the stop of a
						// removed account by the processor — rethrow untouched.
						if (
							err instanceof AccountRemovedError ||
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
						// Record the terminal error phase before crashing (let-it-crash:
						// record state, then rethrow so the event is retried/DLQ'd).
						const message = err instanceof Error ? err.message : String(err);
						await accountService.update(event.accountId, {
							syncPhase: SyncPhase.error,
							lastError: message,
						});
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

interface SyncDeps {
	accountService: IAccountRepository;
	mailboxService: IMailboxRepository;
	messageService: IMessageRepository;
	syncServiceFor: (connection: IImapConnection) => MessageSyncService;
	emit: EmitEvent;
	metrics: WorkerMetrics;
	config: ImapWorkerConfig;
}

/**
 * Sync one batch of messages for a mailbox. Runs under the mailbox lock.
 */
const syncMailboxMessages = async (
	event: SyncMessagesEvent,
	account: AccountItem,
	borrowed: BorrowedConnection,
	lease: MailboxLease,
	deps: SyncDeps,
	log: Logger,
): Promise<void> => {
	const {
		accountService,
		mailboxService,
		messageService,
		emit,
		metrics,
		config,
		syncServiceFor,
	} = deps;

	// Get the mailbox - it must exist (should have been created by mailbox sync)
	const mailbox = await mailboxService.get(account.accountId, event.mailboxId);
	const mailboxId = mailbox.mailboxId;

	const isInbox = mailbox.fullPath.toUpperCase() === "INBOX";

	// Each event carries messageId+uid pairs so the consumer issues one ranged
	// FETCH per batch without re-resolving UIDs. messageIds stays populated for
	// backward compat.
	const queueBodies = async (messages: SyncedMessage[]): Promise<void> => {
		if (messages.length === 0) return;
		const batches = batchSyncedMessages(messages, config.bodyBatchSize);
		log.info(
			{ count: messages.length, batches: batches.length },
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
				};
				return emit(bodyEvent);
			},
			{ concurrency: EVENT_EMIT_CONCURRENCY },
		);
		// The cursor moves next. A round that lost its lease while it waited for the
		// queue must not write over the cursor of the round that took over.
		await lease.renew();
	};

	// Mail that left the folder is in no list of changes, so what the folder holds
	// is held against its rows. That waits for the round that has read all else: a
	// mail that only got another place here has been followed by then. One mail that
	// left is enough: the search it asks for looks for the others too.
	const departedSince = async (
		connection: IImapConnection,
	): Promise<string | undefined> => {
		const synced = await mailboxService.get(account.accountId, mailboxId);
		if (isCursorRebuildNeeded(synced.cursorState)) return undefined;
		const guarded = guardConnectionCursor(
			connection,
			{ mailboxService },
			account.accountId,
			synced,
		);
		await guarded.openBox(synced.fullPath, true, true);
		const listed = new Set(await guarded.search(["ALL"]));
		for await (const rows of unlistedRowsOf(
			listed,
			messageService,
			mailboxId,
			"Settled",
		)) {
			const [gone] = await departedOf(guarded, rows);
			if (gone) return gone.messageId;
		}
		return undefined;
	};

	const { gone, ...result } = await (async () => {
		const connection = await borrowed.getConnection();
		const syncService = syncServiceFor(connection);
		const round = await syncService.syncMessages(
			mailboxId,
			account.accountId,
			account.accountConfigId,
			queueBodies,
			config.headerBatchSize,
		);
		return {
			...round,
			gone:
				round.hasMore || !config.isDepartedMailSearched
					? undefined
					: await departedSince(connection),
		};
	})().finally(() => borrowed.release());
	await lease.renew();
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
		};
		await emit(nextSyncEvent);
		return;
	}

	// A mail that another program moved is followed by the sync of its new folder,
	// so that goes first: this folder takes one more round behind it.
	if (gone && event.isSecondLook) {
		await requestSearch(emit, account, gone, {
			departedFrom: mailboxId,
		});
	} else if (gone) {
		const secondLook: Omit<SyncMessagesEvent, "eventId" | "timestamp"> = {
			type: "SYNC_MESSAGES",
			accountId: event.accountId,
			mailboxId,
			isSecondLook: true,
		};
		await emit(secondLook);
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
