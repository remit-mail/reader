import type { MailboxItem } from "@remit/data-ports";
import { MessageMutation, MessageSyncStatus } from "@remit/domain-enums";
import {
	awaitsMoveBetween,
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isMessageGoneFromOpenMailbox,
	MailboxCursorPausedError,
	type MailFinder,
	mailFinderFor,
	resolveExhaustedPlacementMoveFailure,
	restoreSourcePlacement,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { PlacementMovePushEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { mayStillExist } from "./departed-message.js";
import {
	buildThreadMessageMoveUpdate,
	emitMailboxResync,
	emitMoveResync,
} from "./message-move.js";

interface MoveOutcome {
	kind: "moved" | "not-found" | "trycreate" | "unproven";
	newUid?: number;
}

/**
 * Attempt the IMAP MOVE.
 *
 * Takes two connection handles rather than one: `sourceConnection` and
 * `destinationConnection` wrap the SAME underlying connection but are each
 * cursor-guarded (#1272) against their OWN mailbox — a `guardConnectionCursor`
 * wrap binds `openBox` checks to whichever ONE mailbox snapshot it was built
 * with, so verifying at the destination must never run through the source's
 * guard (it would compare the destination's served UIDVALIDITY against the
 * source's stored one and misfire).
 *
 * - `moved` with a `newUid` — confirmed, either via COPYUID or (see below)
 *   an explicit destination verification.
 * - `trycreate` — the destination mailbox doesn't exist yet; the caller
 *   creates it and retries.
 * - `not-found` — confirmed absent from BOTH source and destination. Only
 *   this outcome supersedes the pending-move marker (drops it, reconciles
 *   the row as an external delete).
 * - `unproven` — the destination holds a mail that may be this one, and nothing
 *   proves that it is.
 * - Any other case throws (propagates for SQS retry, or as
 *   `MailboxCursorPausedError` for the caller's cursor-pause handling) —
 *   including an UNCONFIRMED move (no COPYUID, or an explicit "not
 *   found"/NONEXISTENT from the server) whose message is still sitting at
 *   the source. A MOVE that resolves without a uidMap entry on a
 *   non-UIDPLUS server is a plausible SUCCESS, not evidence the message is
 *   gone (PR #1289 review finding 2) — deleting the local row on that
 *   ambiguity would be data loss. `not-found` is only returned once BOTH
 *   {@link isMessageGoneFromOpenMailbox} confirms the message absent from the
 *   source AND a destination search for the mail misses — a FETCH returning no
 *   row does not, on its own, confirm anything.
 */
const attemptMove = async (
	sourceConnection: IImapConnection,
	destinationConnection: IImapConnection,
	source: MailboxItem,
	destination: MailboxItem,
	uid: number,
	findMail: MailFinder,
): Promise<MoveOutcome> => {
	await sourceConnection.openBox(source.fullPath, false);

	const resolved = await sourceConnection
		.moveMessages([uid], destination.fullPath)
		.then((result) => ({ ok: true as const, newUid: result.uidMap.get(uid) }))
		.catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("TRYCREATE")) {
				return { ok: false as const, trycreate: true as const };
			}
			if (message.includes("not found") || message.includes("NONEXISTENT")) {
				return { ok: false as const, trycreate: false as const };
			}
			throw error;
		});

	if (resolved.ok && resolved.newUid) {
		return { kind: "moved", newUid: resolved.newUid };
	}
	if (!resolved.ok && resolved.trycreate) {
		return { kind: "trycreate" };
	}

	// Unconfirmed: either no COPYUID entry, or the server explicitly claimed
	// "not found" — never trust either without independent verification. The
	// source is asked first: while it holds the mail the MOVE did not happen, and
	// every hit at the destination is an older copy of the same mail (#1122).
	await sourceConnection.openBox(source.fullPath, true);
	if (!(await isMessageGoneFromOpenMailbox(sourceConnection, uid))) {
		throw new Error(
			"Placement move unresolved (unconfirmed, still present at source) — retrying",
		);
	}

	const search = await findMail(destinationConnection, destination);
	if (search.kind === "Found") return { kind: "moved", newUid: search.uid };
	if (search.kind === "Unclear") return { kind: "unproven" };

	return { kind: "not-found" };
};

/**
 * Handle PLACEMENT_MOVE_PUSH events (issue #1271, epic #1281). Drains ONE
 * pending placement-move marker: resolves the UID fresh from the Message row
 * (never trusts a captured value — invariant 1), pushes the IMAP MOVE, and
 * clears the marker ONLY on confirmed success. Every precedence rule (epic
 * invariant 2) is enforced here:
 * - Pending Remit move wins on location: nothing in this handler ever
 *   corrects `message.mailboxId` back toward the source — a resync elsewhere
 *   (message-sync.ts) never overwrites an existing row's `mailboxId` either
 *   (create-only-if-not-exists semantics), so the local move is never undone.
 * - A NEWER local action superseding this marker (drop without pushing) —
 *   see the `message.mailboxId !== marker.destinationMailboxId` check below.
 * - An external delete supersedes the marker entirely — the `not-found`
 *   outcome drops the marker and reconciles the stale row.
 *
 * Cursor-guarded (#1272, epic #1281 invariant 5): both the source and
 * destination mailbox are checked for a non-`normal` `cursorState` before
 * connecting, and the connection is wrapped per-mailbox via
 * `guardConnectionCursor` so no stored UID touches the server while either
 * mailbox's axis is being rebuilt. A trip pauses the push (routine, no
 * alarm) — the marker stays durable and pushes again on the next event.
 */
export const handlePlacementMovePush = async (
	event: PlacementMovePushEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const emit = emitFrom(ctx);
	const {
		account: accountService,
		address: addressService,
		mailbox: mailboxService,
		mailboxSpecialUse: mailboxSpecialUseService,
		message: messageService,
		threadMessage: threadMessageService,
		placementMove: markerService,
		storage: storageService,
		secrets,
	} = ctx.client;

	const { accountId, accountConfigId, messageId } = event;

	const marker = await markerService.find(messageId);
	if (!marker) {
		log.info(
			{ messageId, accountId },
			"No pending placement-move marker (already confirmed or superseded); nothing to push",
		);
		return;
	}

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}
	if (isAccountDeleted(account, log)) {
		return;
	}

	// The folders before the row, as in MESSAGE_MOVE: a row read after a normal
	// folder never carries a UID from before a cursor rebuild.
	const [source, destination] = await Promise.all([
		findMailboxRow(mailboxService, accountId, marker.sourceMailboxId),
		findMailboxRow(mailboxService, accountId, marker.destinationMailboxId),
	]);
	const message = await messageService.get(messageId);
	const { uid } = message;
	const placementRead = {
		status: message.status,
		mailboxId: message.mailboxId,
		uid,
	};

	// A newer local action (drag-and-drop move, auto-moved Undo) already
	// changed the message's location away from what this marker still
	// promises — that later intent wins locally. Drop the now-stale marker
	// without touching IMAP.
	if (message.mailboxId !== marker.destinationMailboxId) {
		await markerService.delete(messageId);
		log.info(
			{
				messageId,
				accountId,
				markerDestination: marker.destinationMailboxId,
				currentMailboxId: message.mailboxId,
			},
			"Placement move superseded by a newer local action; marker dropped without pushing",
		);
		return;
	}

	// The move settled and only its marker is left. The row's UID is one of the
	// destination now, and at the source it names another mail.
	if (
		!awaitsMoveBetween(
			message,
			marker.sourceMailboxId,
			marker.destinationMailboxId,
		)
	) {
		await markerService.delete(messageId);
		log.info(
			{ messageId, accountId, uid },
			"Placement move already settled; marker dropped without pushing",
		);
		return;
	}

	// The filing was cut off before it marked its push as queued, so it may not
	// have got to the addresses either.
	if (marker.state === "pending") {
		await addressService.reconcileJunkOnlyForMessage(
			messageId,
			await mailboxSpecialUseService.resolveJunkRolesForConfig(accountConfigId),
		);
	}

	// The worker has picked up the event and is about to actually attempt the
	// IMAP MOVE — advance the state engine (pending/queued -> processing).
	// Idempotent to call again on a redelivered event (a prior attempt that
	// died mid-flight already left it here).
	await markerService.updateState(messageId, "processing");

	// No MOVE has left for this marker, so the row is settled, not just unmarked.
	if (source.kind === "gone" || destination.kind === "gone") {
		const context = {
			alert: "placement_move_mailbox_unreachable",
			messageId,
			accountId,
			sourceMailboxId: marker.sourceMailboxId,
			destinationMailboxId: marker.destinationMailboxId,
		};
		if (source.kind === "gone") {
			const reconciled = await messageService.deleteIfPlacement(
				messageId,
				placementRead,
			);
			await markerService.delete(messageId);
			log.error(
				{ ...context, reconciled },
				"Placement move not pushed: its source folder is gone; the stale row was reconciled",
			);
			if (destination.kind === "present") {
				await emitMailboxResync(emit, {
					accountId,
					mailboxId: marker.destinationMailboxId,
				});
			}
			return;
		}
		await restoreSourcePlacement(
			{ messageService },
			{
				messageId,
				sourceMailboxId: marker.sourceMailboxId,
				uid,
				syncStatus: MessageSyncStatus.synced,
				abandonedMutation: MessageMutation.none,
			},
		);
		await markerService.delete(messageId);
		log.error(
			context,
			"Placement move not pushed: its destination folder is gone; the row was handed back to its source",
		);
		await emitMailboxResync(emit, {
			accountId,
			mailboxId: marker.sourceMailboxId,
		});
		return;
	}
	const sourceMailbox = source.mailbox;
	const destinationMailbox = destination.mailbox;

	// Cheap frugal skip (epic #1281 invariant 6): either mailbox already known
	// paused never even borrows a connection. Optimization only — the
	// guardConnectionCursor wraps below are the structural guarantee (#1272).
	if (
		isCursorRebuildNeeded(sourceMailbox.cursorState) ||
		isCursorRebuildNeeded(destinationMailbox.cursorState)
	) {
		log.info(
			{
				messageId,
				accountId,
				sourceCursorState: sourceMailbox.cursorState,
				destinationCursorState: destinationMailbox.cursorState,
			},
			"Mailbox cursor not normal; pausing outbound placement-move push this round",
		);
		return;
	}

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			const scope = pool.borrow(account, credentials);

			await scope
				.getConnection()
				.then(async (rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5).
					// Two independently-scoped wraps around the SAME connection — see
					// the attemptMove doc comment for why one guard per mailbox matters.
					const sourceConnection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						sourceMailbox,
					);
					const destinationConnection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						destinationMailbox,
					);

					const findMail = mailFinderFor(
						{ messageService, storageService, log },
						account,
						messageId,
					);
					const attempt = (): Promise<MoveOutcome> =>
						attemptMove(
							sourceConnection,
							destinationConnection,
							sourceMailbox,
							destinationMailbox,
							uid,
							findMail,
						);
					// A row that a cursor rebuild left without a UID has no command to send.
					const search = {
						connection: rawConnection,
						mailboxService,
						findMail,
					};
					const outcome: MoveOutcome =
						uid > 0
							? await attempt()
							: (await mayStillExist(search, accountId))
								? { kind: "unproven" }
								: { kind: "not-found" };

					if (outcome.kind === "trycreate") {
						await destinationConnection.createMailbox(
							destinationMailbox.fullPath,
						);
						throw new Error(
							`Destination mailbox ${destinationMailbox.fullPath} did not exist; created, retrying`,
						);
					}

					if (outcome.kind === "not-found") {
						// External delete supersedes the marker entirely (epic invariant 2).
						await markerService.delete(messageId);
						const reconciled = await messageService.deleteIfPlacement(
							messageId,
							placementRead,
						);
						log.info(
							{
								messageId,
								accountId,
								uid,
								sourceMailboxPath: sourceMailbox.fullPath,
								reconciled,
							},
							"Message no longer at its pending-move source (external delete or moved away); marker dropped, stale row reconciled",
						);
						await emitMoveResync(emit, {
							accountId,
							sourceMailboxId: marker.sourceMailboxId,
							destinationMailboxId: marker.destinationMailboxId,
						});
						return;
					}

					// The row before the marker, as in the terminal resolver: the marker is
					// what says the move still owed the server a push. The row names no
					// abandoned mutation, because the user asked for none.
					if (outcome.kind === "unproven") {
						await restoreSourcePlacement(
							{ messageService },
							{
								messageId,
								sourceMailboxId: marker.sourceMailboxId,
								uid,
								syncStatus: MessageSyncStatus.abandoned,
								abandonedMutation: MessageMutation.none,
							},
						);
						await markerService.delete(messageId);
						log.error(
							{
								alert: "placement_move_unproven",
								messageId,
								accountId,
								uid,
							},
							"Placement move given up: nothing proves which mail is this one; the row was handed back to its source",
						);
						await emitMoveResync(emit, {
							accountId,
							sourceMailboxId: marker.sourceMailboxId,
							destinationMailboxId: marker.destinationMailboxId,
						});
						return;
					}

					const newUid = outcome.newUid as number;
					await messageService.updateUid(
						messageId,
						newUid,
						marker.destinationMailboxId,
					);

					const threadMessage = await threadMessageService.findByMessageId(
						accountConfigId,
						messageId,
					);
					if (threadMessage) {
						const args = buildThreadMessageMoveUpdate(
							threadMessage,
							newUid,
							marker.destinationMailboxId,
						);
						await threadMessageService.update(
							threadMessage.accountConfigId,
							threadMessage.threadMessageId,
							args.set,
							{ composites: args.composites },
						);
					}

					// Confirmed IMAP acknowledgement — the "processed" terminal state.
					// Deleted immediately rather than persisted first (epic invariant
					// 4: no lingering row once the move is no longer pending) — clears
					// ONLY here, never on attempt (the defect issue #1271 fixes).
					await markerService.delete(messageId);

					log.info(
						{
							messageId,
							accountId,
							oldUid: uid,
							newUid,
							destination: destinationMailbox.fullPath,
						},
						"Placement move confirmed on IMAP; marker cleared",
					);

					await emitMoveResync(emit, {
						accountId,
						sourceMailboxId: marker.sourceMailboxId,
						destinationMailboxId: marker.destinationMailboxId,
					});
				})
				.catch(async (error: unknown) => {
					// Expected pause (epic #1281 invariant 3), not a fault: ack and
					// skip rather than propagating into SQS retry/DLQ. The marker
					// stays durable; the push resumes once the mailbox returns to
					// normal (driven by the next PLACEMENT_MOVE_PUSH for this message,
					// or the surviving-marker re-enqueue in PlacementMoveService).
					if (error instanceof MailboxCursorPausedError) {
						log.info(
							{ messageId, accountId, cursorState: error.state },
							"UIDVALIDITY changed; mailbox cursor tripped, pausing outbound placement-move push",
						);
						return;
					}

					if (receiveCount < config.attempts.placementMove) {
						// Transient push failure — expected (connections drop). No alarm;
						// SQS redelivery retries from the still-durable marker.
						throw error;
					}

					// Redelivery budget exhausted: resolve into exactly one of the two
					// terminal outcomes (epic invariant 3) instead of dead-lettering
					// with no diagnosis.
					const { outcome } = await resolveExhaustedPlacementMoveFailure(
						{ markerService, messageService, log },
						{
							placement: placementRead,
							accountId,
							accountConfigId,
							messageId,
							uid,
							sourceMailboxId: marker.sourceMailboxId,
							sourceMailboxPath: sourceMailbox.fullPath,
							getConnection: scope.getConnection,
						},
					);

					if (outcome === "reconciled") {
						await emitMoveResync(emit, {
							accountId,
							sourceMailboxId: marker.sourceMailboxId,
							destinationMailboxId: marker.destinationMailboxId,
						});
						return;
					}

					// Terminal and never re-thrown, so the handler-outcome series
					// records this record as a success. Counted here or it is invisible.
					metrics.imapFailure("PLACEMENT_MOVE_EXHAUSTED", "other", 1);
					log.error(
						{ error: error instanceof Error ? error.message : String(error) },
						"Placement move retry exhausted; message still exists at its source",
					);
					// Terminal — never re-thrown, so the caller acks either way.
				})
				.finally(() => scope.release());
		},
	);
};
