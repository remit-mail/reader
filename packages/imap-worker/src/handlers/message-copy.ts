import { isAcceptedSchemaVersion } from "@remit/data-ports/mutation-events";
import {
	MailboxSyncStatus,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	lacksSource,
	MailboxCursorPausedError,
	type MailSearch,
	mailFinderFor,
	uidMailboxIdOf,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import { tellChangeUndone } from "../change-undone.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { MessageCopyEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { showCopyNotMade } from "./copy-not-made.js";
import { emitMoveResync } from "./message-move.js";
import { ownUidOf } from "./second-row.js";

/**
 * Handle MESSAGE_COPY events.
 * Executes IMAP COPY command and updates local state with new UID.
 *
 * IMAP COPY is not idempotent and the message queue is FIFO per account, so
 * this handler never manufactures a retry to resolve an ambiguous answer: a
 * second COPY duplicates the mail, and a record that keeps coming back blocks
 * every later move, copy and delete for that account (issues #287, #289,
 * #290). Ambiguity is resolved in place, by asking the destination.
 *
 * A fault the server threw is still retried up to
 * the `config.attempts.messageCopy` budget, because it may be a dropped connection.
 * Two guards make that safe: a redelivery asks the destination BEFORE issuing
 * COPY again, and the last attempt settles the row instead of dead-lettering
 * it. The copy row is a reconcile-model dependent (`copySettledMessage` writes
 * its ThreadMessage row at `uid: 0` before the server has confirmed anything,
 * docs/architecture/imap-mutations.md R2) and these terminal settles are its
 * reconciliation path: every verdict the server gives an answer for settles the
 * row out of `uid: 0`/`moving` (#1097). A server that cannot be reached at all
 * gives no verdict — the record dead-letters with the row untouched, because
 * absence is only ever concluded from an answer.
 *
 * Every settle without a copy shows on the original (`showCopyNotMade`), so the
 * person can ask for the copy again.
 */
export const handleMessageCopy = async (
	event: MessageCopyEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, config } = ctx;
	const emit = emitFrom(ctx);
	const {
		account: accountService,
		message: messageService,
		threadMessage: threadMessageService,
		mailbox: mailboxService,
		storage: storageService,
		secrets,
	} = ctx.client;

	const {
		accountId,
		sourceMessageId,
		newMessageId,
		sourceMailboxId,
		destinationMailboxId,
	} = event;

	log.info(
		{
			event: event.type,
			accountId,
			sourceMessageId,
			newMessageId,
			from: sourceMailboxId,
			to: destinationMailboxId,
		},
		"Handling event",
	);

	const account = await accountService.get(accountId);
	if (!account) {
		throw new Error(`Account ${accountId} not found`);
	}

	if (isAccountDeleted(account, log)) {
		return;
	}

	const [copyRow] = await messageService.get([newMessageId]);

	// The copy row is already gone — a reconciliation path settled it. Nothing
	// left to bind a UID to; ack. An attempt that gave the copy up can have stopped
	// before it told the app.
	if (!copyRow) {
		if (receiveCount > 1) await tellChangeUndone(ctx.client, account);
		log.warn(
			{ accountId, sourceMessageId, newMessageId },
			"Skipping MESSAGE_COPY: copy row no longer exists",
		);
		return;
	}

	// This copy already settled — `updateUid` cleared `status: moving` when the
	// server confirmed it. A redelivery reaching here would COPY the message a
	// second time, and COPY has no source-side effect to make that a no-op.
	//
	// `lacksSource`, not the shared unsettled predicate: the question is whether
	// THIS copy is still outstanding. A `deleting` row, and a `moving` one that left
	// a folder, is somebody else's work — reading it as unsettled is what would let
	// the second COPY through.
	const copyPlacement = {
		status: copyRow.status,
		mailboxId: copyRow.mailboxId,
		uid: copyRow.uid,
	};
	// Any delete of the folder that waits by now counted on the copy, so this ends it
	// without the time of one delete (folder-rename-and-delete D13).
	const keepFolderOfOriginal = async (): Promise<void> => {
		const [original] = await messageService.get([sourceMessageId]);
		if (!original) return;
		await mailboxService.transition(accountId, original.mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.failed,
			set: {
				syncFailureReason:
					"A copy of mail in this folder could not be made, so the folder was not deleted",
			},
		});
	};
	// The folder is kept while the copy's row still holds it, so a delete that runs
	// at the same time finds the one or the other.
	const finishGivingUp = async (): Promise<boolean> => {
		await showCopyNotMade(messageService, sourceMessageId);
		await keepFolderOfOriginal();
		const isRemoved = await messageService.deleteIfPlacement(
			newMessageId,
			copyPlacement,
			"MayReturn",
		);
		await tellChangeUndone(ctx.client, account);
		return isRemoved;
	};
	if (!lacksSource(copyRow)) {
		log.info(
			{ accountId, newMessageId, uid: copyRow.uid, status: copyRow.status },
			"Skipping MESSAGE_COPY: the copy already settled against confirmed IMAP state",
		);
		return;
	}
	// An attempt before this one stopped halfway through giving up.
	if (copyRow.abandonedMutation === MessageMutation.copy) {
		await finishGivingUp();
		return;
	}

	// `failed` is an earlier attempt's mark, and the re-drive's: either may
	// have issued a COPY whose answer was lost.
	const earlierAttempt =
		receiveCount > 1 || copyRow.syncStatus === MessageSyncStatus.failed;

	/**
	 * The copy will not be made. Its row says so first (a transition, imap-mutations
	 * R3) and stays `moving` until the original says it too, so a job that is cut off
	 * finishes later, also when the hourly repair sends it. If an earlier COPY did land,
	 * the next sync of the destination lists it as a mail of its own.
	 */
	const giveUpCopy = async (): Promise<boolean> => {
		const givenUp = await messageService.transitionPlacement(
			newMessageId,
			copyPlacement,
			{ abandonedMutation: MessageMutation.copy },
		);
		return givenUp !== undefined && finishGivingUp();
	};

	// The server never answered where the copy is.
	const settleBroken = async (reason: string): Promise<void> => {
		await giveUpCopy();
		log.error(
			{
				alert: "message_copy_unconfirmed",
				accountId,
				sourceMessageId,
				newMessageId,
				sourceMailboxId,
				destinationMailboxId,
				reason,
			},
			"Copy could not be bound to a destination UID; the copy was given up and its row removed",
		);
	};

	const findDestination = () =>
		findMailboxRow(mailboxService, accountId, destinationMailboxId);

	const settleDestinationGone = async (): Promise<void> => {
		const reconciled = await giveUpCopy();
		log.warn(
			{
				metric: "message_copy_destination_gone",
				accountId,
				sourceMessageId,
				newMessageId,
				mailboxId: destinationMailboxId,
				reconciled,
			},
			"Skipping MESSAGE_COPY: destination mailbox no longer exists (deleted); optimistic copy row reconciled away",
		);
	};

	if ((await findDestination()).kind === "gone") {
		await settleDestinationGone();
		return;
	}

	if (!isAcceptedSchemaVersion(event.schemaVersion)) {
		await settleBroken("event was minted under an unknown contract");
		return;
	}

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			// The source folder can be deleted between enqueue and this sync, leaving
			// a queued event pointing at a gone row. The lookup then throws
			// NotFoundError forever, and on the account's per-group FIFO that head
			// message stalls the whole pipeline (issues #287, #289, #290). A deleted
			// source mailbox makes the copy moot: ack with a WARN.
			const source = await findMailboxRow(
				mailboxService,
				accountId,
				sourceMailboxId,
			);
			if (source.kind === "gone") {
				log.warn(
					{ accountId, sourceMessageId, mailboxId: sourceMailboxId },
					"Skipping MESSAGE_COPY: source mailbox no longer exists (deleted)",
				);
				return;
			}
			const mailbox = source.mailbox;

			// The original's own UID, read after its folder, never the event's: that
			// names another mail after a cursor rebuild. An original that has left the
			// folder has none here, nor has one that a cursor rebuild left without.
			const [original] = await messageService.get([sourceMessageId]);
			let uid =
				original && uidMailboxIdOf(original) === sourceMailboxId
					? original.uid
					: 0;

			// Asked again: a rename runs on another queue and can land while the
			// credentials are resolved.
			const destination = await findDestination();
			if (destination.kind === "gone") {
				await settleDestinationGone();
				return;
			}
			const destinationMailboxPath = destination.mailbox.fullPath;

			// The copy row carries the source's envelope, size and content hash, so
			// the destination can be asked where this copy is. Always on the
			// UNGUARDED handle: a `guardConnectionCursor` wrap is bound to the SOURCE
			// mailbox snapshot alone, and opening the destination through it trips
			// that mailbox into a rebuild.
			const findCopy = mailFinderFor(
				{ messageService, storageService, log },
				account,
				newMessageId,
			);
			const probeDestination = (
				connection: IImapConnection,
			): Promise<MailSearch> => findCopy(connection, destination.mailbox);

			const settleCopied = async (newUid: number): Promise<void> => {
				// `updateUid` writes the confirmed uid, `active` and `synced` in one
				// statement, so the second write this used to make said nothing the
				// first had not — and said it without a predicate.
				await messageService.updateUid(
					newMessageId,
					newUid,
					destinationMailboxId,
				);

				const threadMessage = await threadMessageService.findByMessageId(
					account.accountConfigId,
					newMessageId,
				);
				if (threadMessage) {
					await threadMessageService.update(
						threadMessage.accountConfigId,
						threadMessage.threadMessageId,
						{ uid: newUid },
						{
							composites: {
								sentDate: threadMessage.sentDate,
								mailboxId: threadMessage.mailboxId,
								isRead: threadMessage.isRead,
								isDeleted: threadMessage.isDeleted,
								hasStars: threadMessage.hasStars,
								hasAttachment: threadMessage.hasAttachment,
							},
						},
					);
				}

				log.info(
					{
						sourceMessageId,
						newMessageId,
						oldUid: uid,
						newUid,
						destination: destinationMailboxPath,
					},
					"Message copied successfully",
				);
			};

			// The destination answered that it does not hold this message, so the
			// copy never landed and the optimistic row records something the server
			// does not have. Deleting it (with its ThreadMessage rows) is the exact
			// reality. Routine: metric, no alarm.
			const settleNeverLanded = async (reason: string): Promise<void> => {
				const reconciled = await giveUpCopy();
				log.info(
					{
						metric: "message_copy_not_landed",
						accountId,
						sourceMessageId,
						newMessageId,
						destination: destinationMailboxPath,
						reconciled,
						reason,
					},
					"Copy absent from its destination; optimistic copy row reconciled away",
				);
			};

			const scope = pool.borrow(account, credentials);

			// A paused cursor settles rather than acks: acking leaves the optimistic
			// row at `uid: 0`/`moving` with nothing to re-enqueue it and no folder
			// set for the cursor rebuild to find it in (issue #1203). Like every
			// other verdict on this row, it reconciles rather than waits (R2,
			// docs/architecture/imap-mutations.md) — the settle below IS the
			// reconciliation path, since the destination is not paused and no
			// rebuild is coming for it.
			//
			// What may be concluded from the pause depends on what was issued, and
			// `receiveCount` alone does not say: `commandIssued` is what this round
			// did, a redelivery is what an earlier one may have done and lost with
			// its connection. Where neither says the server may have been asked, the
			// row records something the server was never told about and reconciling
			// it away is exact. Otherwise the copy may be there, and the person would
			// hear that it was not made.
			// The pause is on the source and says nothing about the destination,
			// which is probed on the unguarded handle anyway, so the destination is
			// asked before anything is deleted and silence settles broken.
			//
			// A settle is a settle, so both folders re-read their counts from IMAP,
			// the same resync the move and delete handlers run: the destination is
			// not paused, so nothing else is coming to re-project it.
			const settlePausedCopy = async (
				commandIssued: boolean,
			): Promise<void> => {
				const mayHaveIssued = commandIssued || earlierAttempt;

				if (!mayHaveIssued) {
					await settleNeverLanded(
						"source mailbox cursor paused before the copy",
					);
				} else {
					const probe = await probeDestination(await scope.getConnection());
					if (probe.kind === "Found") {
						await settleCopied(probe.uid);
					} else if (probe.kind === "Absent") {
						await settleNeverLanded(
							"redelivered onto a paused source cursor, absent from destination",
						);
					} else {
						await settleBroken(
							`redelivered onto a paused source cursor, and the destination answers ${probe.kind}`,
						);
					}
				}

				await emitMoveResync(emit, {
					accountId,
					sourceMailboxId,
					destinationMailboxId,
				});
			};

			// Cheap frugal skip (epic #1281 invariant 6): a mailbox already known
			// paused never even opens a connection on a first delivery. Optimization
			// only — the guardConnectionCursor openBox wrap below is the structural
			// guarantee.
			if (isCursorRebuildNeeded(mailbox.cursorState)) {
				log.info(
					{ accountId, sourceMessageId, mailboxId: sourceMailboxId },
					"Mailbox cursor not normal; pausing outbound copy this round",
				);
				await settlePausedCopy(false).finally(() => scope.release());
				return;
			}

			// Flipped the instant the COPY leaves, so every settle downstream of it
			// knows the server was asked. IMAP COPY is not idempotent, so this is
			// the flag that must never be inferred.
			let commandIssued = false;

			await scope
				.getConnection()
				.then(async (rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5):
					// a fresh mismatch trips the mailbox and throws once the SELECT
					// reveals it.
					const connection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						mailbox,
					);

					// A redelivery means the previous attempt threw, which does not
					// mean its COPY failed — the tagged OK can be lost with the
					// connection. Ask before copying again, or the retry is what
					// duplicates the mail. `Absent` is an answer the server gave, so
					// copying again is safe. `Unsearchable` is silence and `Unclear` is no
					// proof, and copying on either is the duplicate this guard exists to
					// prevent.
					if (earlierAttempt) {
						const earlier = await probeDestination(rawConnection);
						if (earlier.kind === "Found") {
							await settleCopied(earlier.uid);
							return;
						}
						if (earlier.kind !== "Absent") {
							await settleBroken(
								`redelivered, and the destination answers ${earlier.kind}`,
							);
							return;
						}
					}

					uid = await ownUidOf(
						{ ctx, account, mailbox, connection },
						{ messageId: sourceMessageId, uid },
						"Copy",
					);

					if (uid === 0) {
						await settleNeverLanded("the original has no UID in its folder");
						return;
					}

					// Execute IMAP COPY
					commandIssued = true;
					const result = await connection.copyMessages(
						[uid],
						destinationMailboxPath,
					);

					const copiedUid = result.uidMap.get(uid);
					if (copiedUid) {
						await settleCopied(copiedUid);
						return;
					}

					// A server without UIDPLUS answers a perfectly successful COPY
					// with no COPYUID entry, so an empty map is UNCONFIRMED, never
					// evidence the server matched nothing (#1097). The destination is
					// asked before any verdict, as `message-move.ts` does (#912, #979).
					const probe = await probeDestination(rawConnection);
					if (probe.kind === "Found") {
						await settleCopied(probe.uid);
						return;
					}
					if (probe.kind === "Absent") {
						await settleNeverLanded(
							"no COPYUID entry, absent from destination",
						);
						return;
					}
					await settleBroken(
						`no COPYUID entry, and the destination answers ${probe.kind}`,
					);
				})
				.catch(async (error: unknown) => {
					if (error instanceof MailboxCursorPausedError) {
						log.info(
							{
								accountId,
								sourceMessageId,
								mailboxId: sourceMailboxId,
								cursorState: error.state,
							},
							"Mailbox cursor not normal; pausing outbound copy this round",
						);
						await settlePausedCopy(commandIssued);
						return;
					}

					const errorMessage =
						error instanceof Error ? error.message : String(error);

					// Handle TRYCREATE - destination doesn't exist
					if (errorMessage.includes("TRYCREATE")) {
						log.info(
							{ destinationMailboxPath },
							"Destination mailbox doesn't exist, creating",
						);
						const connection = await scope.getConnection();
						await connection.createMailbox(destinationMailboxPath);
						// Re-throw to let the event be retried against the folder just
						// created. Kept unconditional past the attempt budget, as the
						// move path does: the destination now exists, so the record is
						// worth redriving from the DLQ.
						throw error;
					}

					// Handle source message not found on IMAP - already deleted (fail the copy)
					if (
						errorMessage.includes("not found") ||
						errorMessage.includes("NONEXISTENT")
					) {
						log.info(
							{ sourceMessageId, uid },
							"Source message not found on IMAP, marking copy as failed",
						);
						await giveUpCopy();
						return;
					}

					if (receiveCount < config.attempts.messageCopy) {
						// Transient copy failure — expected (connections drop). Queue
						// redelivery retries, and the probe above keeps the retry from
						// copying the message twice.
						await messageService.transitionPlacement(
							newMessageId,
							{ status: MessageStatus.moving },
							{ syncStatus: MessageSyncStatus.failed },
						);
						throw error;
					}

					// Redelivery budget exhausted. Dead-lettering here would leave the
					// row at `uid: 0`/`moving` with nothing left to settle it and the
					// account's FIFO group still holding the record, so the row is
					// resolved into one terminal outcome instead — never by inferring
					// the server's state from our own failures. A server that cannot be
					// reached reaches no verdict: the probe throws and the record
					// dead-letters with the row untouched.
					const probe = await probeDestination(await scope.getConnection());
					if (probe.kind === "Found") {
						await settleCopied(probe.uid);
						return;
					}
					if (probe.kind === "Absent") {
						await settleNeverLanded(`retry exhausted: ${errorMessage}`);
						return;
					}
					await settleBroken(`retry exhausted: ${errorMessage}`);
				})
				.finally(() => scope.release());
		},
	);
};
