import type { MessageFlagPushItem } from "@remit/data-ports";
import { isNotFoundError } from "@remit/data-ports/errors";
import { MessageSystemFlag, SyncPhase } from "@remit/domain-enums";
import {
	FlagRefusedError,
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isGivenBack,
	isMessageGoneFromOpenMailbox,
	isPlacementUnsettled,
	MailboxCursorPausedError,
	MailLeftFolderError,
	resolveExhaustedFlagPushFailure,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { BorrowedConnection } from "../connection-pool.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { FlagPushEvent } from "../events.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { emitMailboxResync } from "./message-move.js";

/**
 * How long a change may still go out. Meanwhile the person can have changed the
 * mail on another device, and a change that comes late would undo that. A stopgap
 * until the server's own change counter can tell (#1947).
 *
 * - `afterFirstTry` is longer than the retries of one job take, also when a
 *   release holds them up.
 * - `afterMade` is much longer, because many changes at once wait in line behind
 *   each other before their first try. After it the job counts as lost, and the
 *   next sync round sends one that drops the change.
 */
export const FLAG_PUSH_TIME_LIMIT_MS = {
	afterFirstTry: 20 * 60 * 1000,
	afterMade: 24 * 60 * 60 * 1000,
};

const wasTried = ({ state }: MessageFlagPushItem): boolean =>
	state === "processing";

const isTooLate = (marker: MessageFlagPushItem): boolean =>
	Date.now() - marker.createdAt > FLAG_PUSH_TIME_LIMIT_MS.afterMade ||
	(wasTried(marker) &&
		Date.now() - marker.updatedAt > FLAG_PUSH_TIME_LIMIT_MS.afterFirstTry);

/**
 * Handle FLAG_PUSH events (issue #1273, epic #1281). Drains ONE pending
 * flag-push marker: resolves the message's UID and CURRENT mailbox fresh
 * from the Message row (never a value captured at enqueue — invariant 1),
 * pushes the IMAP STORE (add or remove, per the marker's `operation`), and
 * clears the marker ONLY on confirmed success.
 *
 * The change is owed until the server shows it, or shows that it kept its own
 * state. Then the row goes back to that state, so the person sees it. In every
 * other case the marker stays, and the next sync round that reaches the server
 * sends it again (`wakeOwedFlagPushes`), until {@link FLAG_PUSH_TIME_LIMIT_MS} is
 * over. After that the change is dropped and the app shows what the server has.
 *
 * Precedence (epic invariant 2):
 * - While pending, resync never reverts the flag — nothing in this handler
 *   (or anywhere else) reads flags FROM IMAP back into `MessageFlag`/
 *   `ThreadMessage` for an existing row; the only flag-state writes happen
 *   here (confirmed push) or in `FlagQueueService` (the user's own local
 *   flip, which already applied before this marker existed).
 * - A later flip of the SAME field already replaced this marker (`put`) by
 *   the time this event is processed, and `markerService.find` returns the
 *   CURRENT marker. One that replaces it during the push is kept, because the
 *   marker is deleted only while it asks for the change that was pushed.
 * - A mail that has left its folder keeps its marker, and this job asks for a sync
 *   of the folder, which has all mail that left searched for. An external delete
 *   supersedes the marker entirely: when no folder has the mail, the search removes
 *   the marker with the row.
 * - A mail that is marked `\Deleted` keeps its marker until a sync round found
 *   nothing new, because another program can have copied it to its new folder.
 *
 * Cursor-guarded (#1272, epic #1281 invariant 5): the connection is wrapped
 * via `guardConnectionCursor` around the mailbox's current `openBox` choke
 * point, so no stored UID touches the server while the mailbox's axis is
 * being rebuilt. A trip pauses the push (routine, no alarm) — the marker
 * stays durable and pushes again on the next event or sync tick.
 */
export const handleFlagPush = async (
	event: FlagPushEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const {
		account: accountService,
		mailbox: mailboxService,
		message: messageService,
		flagPush: markerService,
		flagQueue,
		secrets,
	} = ctx.client;
	const { accountId, accountConfigId, messageId, flagName } = event;

	const isReadOrStar =
		flagName === MessageSystemFlag.Seen ||
		flagName === MessageSystemFlag.Flagged;

	/**
	 * The unread count follows the marker, so this comes after the marker is gone.
	 */
	const tellUndone = async (): Promise<void> => {
		if (!isReadOrStar) return;
		await tellChangeUndone(ctx.client, { accountId, accountConfigId });
	};

	const marker = await markerService.find(messageId, flagName);
	if (!marker) {
		// The attempt before this one can have stopped between the two. Nothing says
		// whether it did, and an app that reads once too often shows nothing wrong.
		if (receiveCount > 1) await tellUndone();
		log.info(
			{ messageId, flagName, accountId },
			"No pending flag-push marker (already confirmed or superseded); nothing to push",
		);
		return;
	}

	// Every way out from here on is a try, also a worker that is stopped halfway,
	// except the two that say otherwise. `marker` keeps the state from before.
	await markerService.markTried(marker);

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}
	if (isAccountDeleted(account, log)) {
		return;
	}

	const [message] = await messageService.get([messageId]);

	// The row is gone, so its marker is orphaned; drop it without touching IMAP.
	if (!message) {
		await markerService.delete(marker);
		log.info(
			{ messageId, flagName, accountId },
			"Message row no longer exists; flag-push marker dropped without pushing",
		);
		return;
	}

	/** False when the account has to sign in first. */
	const onServer = (
		work: (scope: BorrowedConnection) => Promise<void>,
	): Promise<boolean> =>
		withOAuthLifecycle(
			buildLifecycleDeps(secrets, accountService, ctx.oauth),
			account,
			log,
			(credentials) => {
				const scope = pool.borrow(account, credentials);
				return work(scope).finally(() => scope.release());
			},
		);

	// The message carries a move still in flight — `MessageMoveService`'s or
	// `PlacementMoveService`'s local optimistic write, not yet confirmed by the
	// server. A STORE resolved against this row addresses the destination
	// folder at the SOURCE folder's uid: a different message (issue #496). This
	// is the wait half of the wait-or-reconcile decision
	// (docs/architecture/imap-mutations.md R2) — the push blocks until the move
	// it depends on settles: dropping the marker would leave the app showing a
	// change the server never got.
	//
	// Waiting in line behind Remit's own move is no try. But a move also waits when
	// the server is away, and then the time counts. So the server is reached first.
	if (isPlacementUnsettled(message)) {
		const reached = await onServer(async (scope) => {
			await scope.getConnection();
		});
		if (reached && !wasTried(marker)) await markerService.markUntried(marker);
		log.info(
			{ messageId, flagName, accountId },
			"Message has a move in flight; pausing outbound flag push until it settles",
		);
		return;
	}

	// A cursor rebuild could not tell which mail is the row's own, and sync settles
	// that.
	if (message.uid === 0) {
		log.info(
			{ messageId, flagName, accountId },
			"Message has no UID; pausing outbound flag push until sync finds its mail",
		);
		return;
	}

	// The folder can be deleted between enqueue and this push, leaving a marker
	// pointing at a gone row. The lookup then throws NotFoundError forever, and
	// on the account's per-group FIFO that head message stalls the whole pipeline
	// (issues #287, #289, #290). The push is moot — drop the orphaned marker (as
	// the message-gone branch above already does) and ack with a WARN.
	const mailbox = await mailboxService
		.get(accountId, message.mailboxId)
		.catch((error: unknown) => {
			if (isNotFoundError(error)) return null;
			throw error;
		});
	if (!mailbox) {
		await markerService.delete(marker);
		log.warn(
			{ messageId, flagName, accountId, mailboxId: message.mailboxId },
			"Skipping FLAG_PUSH: mailbox no longer exists (deleted); marker dropped",
		);
		return;
	}

	// Cheap frugal skip (epic #1281 invariant 6): a mailbox already known
	// paused never even borrows a connection. Optimization only — the
	// guardConnectionCursor wrap below is the structural guarantee (#1272).
	if (isCursorRebuildNeeded(mailbox.cursorState)) {
		log.info(
			{ messageId, flagName, accountId, cursorState: mailbox.cursorState },
			"Mailbox cursor not normal; pausing outbound flag push this round",
		);
		return;
	}

	// The row again, after its folder: a cursor rebuild in between gave it another
	// UID, and the one read first names another mail now.
	const [current] = await messageService.get([messageId]);
	if (!current) {
		log.info(
			{ messageId, flagName, accountId },
			"Message was removed while its flag push was read; its marker went with it",
		);
		return;
	}
	if (current.uid !== message.uid || current.mailboxId !== message.mailboxId) {
		if (!wasTried(marker)) await markerService.markUntried(marker);
		log.info(
			{ messageId, flagName, accountId },
			"Message changed place while its flag push was read; pausing the push until the next sync",
		);
		return;
	}

	/** False when another job settled the change, or the person made another one. */
	const isStillAsked = async (): Promise<boolean> => {
		const latest = await markerService.find(messageId, flagName);
		return (
			latest?.operation === marker.operation &&
			latest.createdAt === marker.createdAt
		);
	};

	/** The app shows the flag as `present` says, or as it already did when nobody knows. */
	const drop = async (present?: boolean): Promise<void> => {
		if (!(await isStillAsked())) return;
		if (present !== undefined) {
			await flagQueue.showServerState(marker, present);
		}
		await markerService.delete(marker);
		await tellUndone();
	};

	// A read or star change is only owed when it turned the flag around. A keyword
	// is also taken off a mail that never had it, so there is no state to go back to.
	const undo = (): Promise<void> =>
		drop(isReadOrStar ? marker.operation === "remove" : undefined);

	const isLate = isTooLate(marker);

	const dropLate = async (connection: IImapConnection): Promise<void> => {
		const [served] = await connection.fetchMessages([message.uid]);
		if (served) {
			await drop(served.flags.includes(flagName));
		} else if (await isMessageGoneFromOpenMailbox(connection, message.uid)) {
			// Where the mail is now, sync takes over the server's flags without a marker.
			await undo();
		} else {
			throw new Error(`No flags for uid ${message.uid} in this FETCH`);
		}
		log.info(
			{ messageId, flagName, accountId, operation: marker.operation },
			"Flag change came too late; it is dropped and the app shows the server's state",
		);
	};

	/**
	 * The change stays owed: a sync round sends it to the folder where the mail is
	 * found. The folder's sync asks for the search, and not this job, because one
	 * sync at a time waits for a folder. So many changes ask for one search.
	 */
	const syncFolder = async (): Promise<void> => {
		if (isGivenBack(message)) return;
		await emitMailboxResync(emitFrom(ctx), {
			accountId,
			mailboxId: mailbox.mailboxId,
		});
	};

	/**
	 * Another program that moves a mail by copying it leaves the original behind,
	 * marked `\Deleted`. Sync follows the copy, so the change waits for that. A job
	 * sent after the first try comes from a round, before it asks every folder for
	 * news. When that round has ended, all copies were followed, and a mail that is
	 * still here has none. The change then stands where it is.
	 */
	const isNothingLeftToSync =
		wasTried(marker) &&
		event.timestamp > marker.updatedAt &&
		event.timestamp <= (account.lastSyncAt ?? 0) &&
		account.syncPhase === SyncPhase.complete;

	await onServer(async (scope) => {
		const getGuardedConnection = async (): Promise<IImapConnection> =>
			guardConnectionCursor(
				await scope.getConnection(),
				{ mailboxService },
				accountId,
				mailbox,
			);

		await getGuardedConnection()
			.then(async (connection) => {
				// Two jobs for one change can wait for the same connection. Storing it a
				// second time would undo what another device did in between.
				if (!(await isStillAsked())) return;

				// A session that already had the folder open can answer with flags from
				// before another device changed them, so a late change selects it again.
				await connection.openBox(mailbox.fullPath, false, isLate);

				if (isLate) {
					await dropLate(connection);
					return;
				}

				const { isMarkedDeleted } = await connection.changeFlag(
					message.uid,
					flagName,
					marker.operation,
				);
				if (isMarkedDeleted && !isNothingLeftToSync) {
					log.info(
						{ messageId, flagName, accountId, operation: marker.operation },
						"Message is marked as deleted and can have a copy elsewhere; its flag change stays owed",
					);
					return;
				}

				// Confirmed by the server — never cleared on attempt (the defect
				// issue #1273 fixes).
				await markerService.delete(marker);

				log.info(
					{
						messageId,
						flagName,
						accountId,
						operation: marker.operation,
						uid: message.uid,
						mailboxPath: mailbox.fullPath,
					},
					"Flag push confirmed on IMAP; marker cleared",
				);
			})
			.catch(async (error: unknown) => {
				if (error instanceof MailboxCursorPausedError) throw error;

				// The server answered, so trying again would only hold back the
				// account's other work in this queue.
				if (error instanceof FlagRefusedError) {
					await undo();
					log.warn(
						{ messageId, flagName, accountId, operation: marker.operation },
						"Mail server did not take the flag change; it is undone",
					);
					return;
				}

				if (error instanceof MailLeftFolderError) {
					await syncFolder();
					log.info(
						{ messageId, flagName, accountId, operation: marker.operation },
						"Message is no longer in its folder; its flag change stays owed",
					);
					return;
				}

				// Transient push failure — expected (connections drop). No alarm;
				// queue redelivery retries from the still-durable marker.
				if (receiveCount < config.attempts.flagPush) {
					throw error;
				}

				// Redelivery budget exhausted: resolve into exactly one of the
				// two terminal outcomes (epic invariant 3) instead of
				// dead-lettering with no diagnosis.
				const { outcome } = await resolveExhaustedFlagPushFailure(
					{ log },
					{
						accountId,
						accountConfigId,
						messageId,
						flagName,
						uid: message.uid,
						mailboxPath: mailbox.fullPath,
						// The one of this attempt may be what broke.
						getConnection: async () => {
							await scope.release();
							return getGuardedConnection();
						},
					},
				);

				if (outcome === "departed") {
					await syncFolder();
					return;
				}

				await undo();

				// Terminal and never re-thrown, so the handler-outcome series
				// records this record as a success. Counted here or it is invisible.
				metrics.imapFailure("FLAG_PUSH_EXHAUSTED", "other", 1);
				log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"Flag push retry exhausted; the change is undone",
				);
				// Terminal — never re-thrown, so the caller acks either way.
			})
			.catch((error: unknown) => {
				// Expected pause (epic #1281 invariant 3), not a fault: ack and
				// skip rather than propagating into queue retry/DLQ. The marker
				// stays durable; the push resumes once the mailbox returns to
				// normal.
				if (!(error instanceof MailboxCursorPausedError)) throw error;
				log.info(
					{ messageId, flagName, accountId, cursorState: error.state },
					"UIDVALIDITY changed; mailbox cursor tripped, pausing outbound flag push",
				);
			});
	});
};
