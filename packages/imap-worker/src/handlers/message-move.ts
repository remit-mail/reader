import type { MessageItem, ThreadMessageItem } from "@remit/data-ports";
import { isAcceptedSchemaVersion } from "@remit/data-ports/mutation-events";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	awaitsMoveBetween,
	guardConnectionCursor,
	type IImapConnection,
	isCursorRebuildNeeded,
	isMessageGoneFromOpenMailbox,
	MailboxCursorPausedError,
	type MailFinder,
	mailFinderFor,
	restoreSourcePlacement,
	type SearchedFolder,
} from "@remit/mailbox-service";
import { isAccountDeleted } from "../account-check.js";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type { MessageMoveEvent, SyncMessagesEvent } from "../events.js";
import { findMailboxRow } from "../mailbox-row.js";
import { withOAuthLifecycle } from "../with-oauth-lifecycle.js";
import { buildLifecycleDeps } from "../with-oauth-lifecycle-deps.js";
import { mayStillExist } from "./departed-message.js";
import { resolveExhaustedMessageMoveFailure } from "./message-move-terminal.js";

type EmitSyncMessages = (
	event: Omit<SyncMessagesEvent, "eventId" | "timestamp">,
) => Promise<unknown>;

/**
 * Re-read both folders' counts from IMAP after a move by enqueuing the existing
 * per-folder SYNC_MESSAGES sync. Counts are a projection of IMAP, never mutated
 * locally — the move shifted a message between source and destination, so both
 * folders must refresh through the one-way pipeline.
 */
export const emitMoveResync = async (
	emit: EmitSyncMessages,
	params: {
		accountId: string;
		sourceMailboxId: string;
		destinationMailboxId: string;
	},
): Promise<void> => {
	const { accountId, sourceMailboxId, destinationMailboxId } = params;
	await Promise.all(
		[sourceMailboxId, destinationMailboxId].map((mailboxId) =>
			emit({ type: "SYNC_MESSAGES", accountId, mailboxId }),
		),
	);
};

/**
 * The one-folder half of {@link emitMoveResync}, for a mutation that has no
 * destination — a permanent delete removed local rows the server still holds,
 * and only a resync of that folder puts them back.
 */
export const emitMailboxResync = async (
	emit: EmitSyncMessages,
	params: { accountId: string; mailboxId: string },
): Promise<void> => {
	await emit({ type: "SYNC_MESSAGES", ...params });
};

/**
 * What the server says about a mutation that a paused cursor interrupted.
 * `gone` is an answer both folders gave.
 */
export type PausedPlacement =
	| { kind: "at-source" }
	| { kind: "gone" }
	| { kind: "unproven"; reason: string };

/**
 * Ask the server which folder holds a message whose mutation a
 * paused cursor interrupted (issue #1203).
 *
 * Reached only on a redelivery, where "the command never left" has stopped
 * being provable: the earlier attempt's tagged OK can be lost with the
 * connection, so restoring the source pair on that assumption would write a
 * settled placement naming a folder the server has already moved the mail out
 * of. `message-copy.ts` asks the same question for the same reason.
 *
 * The SOURCE is asked first and a hit ends it, the gate `confirmTrashMoveUid`
 * documents (#1122): where the mutation never ran, every hit at the destination
 * is an older copy of the same mail — a sieve `fileinto` + `keep`, a multi-label
 * store — and binding to it hands a later delete that copy's uid.
 *
 * The source's silence, however, is not the mirror image of its hit. Every
 * caller here reaches this on a paused cursor, which means the source's
 * UIDVALIDITY has moved and the folder may have been recreated holding nothing
 * it held before — so "not at the source" is an answer about the folder, not
 * about our mutation, and a hit at the destination is a sighting rather than a
 * confirmation. That is `unproven`, and so is the row nothing can be searched by,
 * where the server was never asked and its silence says nothing.
 *
 * Identity, not position, is what makes this askable at all: a paused cursor
 * means the source's UIDVALIDITY has moved, so every stored uid for it names
 * something else, but a search for the mail itself is independent of the axis and
 * answers the same question the cursor rebuild matches rows by. For that reason
 * the caller passes the UNGUARDED connection — a `guardConnectionCursor` wrap
 * refuses to open the mailbox at all, and it is bound to the source's snapshot
 * anyway, so opening the destination through it would trip that mailbox too.
 */
export const probePausedPlacement = async (
	connection: IImapConnection,
	input: {
		findMail: MailFinder;
		source: SearchedFolder;
		destination: SearchedFolder;
	},
): Promise<PausedPlacement> => {
	const { findMail, source, destination } = input;

	const atSource = await findMail(connection, source);
	switch (atSource.kind) {
		case "Found":
			return { kind: "at-source" };
		case "Unsearchable":
			return {
				kind: "unproven",
				reason: "no Message-ID and no stored body to ask either folder with",
			};
		case "Unclear":
			return {
				kind: "unproven",
				reason: "the source holds this mail with other content",
			};
	}

	const atDestination = await findMail(connection, destination);
	return atDestination.kind === "Absent"
		? { kind: "gone" }
		: {
				kind: "unproven",
				reason:
					"the destination holds this mail but the source's uid axis has moved, so the sighting does not prove this mutation ran",
			};
};

/**
 * Resync the affected folders only once the IMAP move has resolved. A move that
 * fails (or is retried) must not refresh counts off a move that didn't happen,
 * so the resync is sequenced strictly after `performMove`.
 */
export const moveThenResync = async (
	performMove: () => Promise<void>,
	resync: () => Promise<void>,
): Promise<void> => {
	await performMove();
	await resync();
};

/**
 * Build the `set` and `composites` payload for the ThreadMessage update on a
 * MESSAGE_MOVE.
 *
 * The CURRENT row state goes in `composites`; the NEW values go in `set`.
 * ElectroDB uses `composites` to run the conditional check on the existing row
 * AND to compute the previous sort-key values needed to recompute the new ones.
 * Passing the NEW values in `composites` makes the conditional check fail with
 * ConditionalCheckFailedException, which ElectroDB wraps as NotFoundError, and
 * the caller silently drops the update. Same root cause as PR #186 fixed for
 * `flag-queue.ts`.
 */
export const buildThreadMessageMoveUpdate = (
	threadMessage: Pick<
		ThreadMessageItem,
		| "sentDate"
		| "mailboxId"
		| "isRead"
		| "isDeleted"
		| "hasStars"
		| "hasAttachment"
	>,
	newUid: number,
	destinationMailboxId: string,
) => ({
	set: {
		uid: newUid,
		mailboxId: destinationMailboxId,
		isDeleted: false,
	},
	composites: {
		sentDate: threadMessage.sentDate,
		mailboxId: threadMessage.mailboxId,
		isRead: threadMessage.isRead,
		isDeleted: threadMessage.isDeleted,
		hasStars: threadMessage.hasStars,
		hasAttachment: threadMessage.hasAttachment,
	},
});

/**
 * Handle MESSAGE_MOVE events.
 * Executes IMAP MOVE command and updates local state with new UID.
 *
 * A failing move retries on SQS redelivery until `receiveCount` reaches
 * the `config.attempts.messageMove` budget, at which point
 * {@link resolveExhaustedMessageMoveFailure} asks IMAP where the message
 * actually is and settles the row into one terminal outcome (issue #655).
 * Before that, `syncStatus: failed` marked every attempt and nothing ever
 * settled the row, so an exhausted move sat `moving`/`failed` forever.
 */
export const handleMessageMove = async (
	event: MessageMoveEvent,
	ctx: ProcessContext,
	receiveCount: number,
): Promise<void> => {
	const { log, pool, metrics, config } = ctx;
	const emit = emitFrom(ctx);
	const {
		account: accountService,
		message: messageService,
		threadMessage: threadMessageService,
		mailbox: mailboxService,
		storage: storageService,
		secrets,
	} = ctx.client;

	const { accountId, messageId, sourceMailboxId, destinationMailboxId } = event;

	log.info(
		{
			event: event.type,
			accountId,
			messageId,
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

	// The folder before the row: a cursor rebuild renumbers the rows before it
	// returns the folder to normal, so a row read after a normal folder never
	// carries a UID of the axis before it.
	const source = await findMailboxRow(
		mailboxService,
		accountId,
		sourceMailboxId,
	);
	const [message] = await messageService.get([messageId]);

	// The message row is already gone — some other reconciliation path deleted
	// it. The move is moot; ack without touching IMAP.
	if (!message) {
		log.warn(
			{ accountId, messageId },
			"Skipping MESSAGE_MOVE: message row no longer exists",
		);
		return;
	}

	// This move already settled — `updateUid` cleared `status: moving` once the
	// server confirmed it. A redelivery reaching here would MOVE a UID the
	// source no longer holds, fail, and on exhaustion read the source's honest
	// "gone" as grounds to reconcile away a row that is correct. There is no
	// marker to find missing (unlike FLAG_PUSH and PLACEMENT_MOVE_PUSH), so the
	// row's own pending marker is what stands in for one.
	//
	// THIS move, not any: a row a delete has since claimed is `deleting`, and one
	// a later move claimed names other folders. Neither is this move's to finish.
	if (!awaitsMoveBetween(message, sourceMailboxId, destinationMailboxId)) {
		log.info(
			{ accountId, messageId, uid: message.uid, status: message.status },
			"Skipping MESSAGE_MOVE: the row no longer waits for this move",
		);
		return;
	}

	// The row's own UID, never the event's: a cursor rebuild since the enqueue
	// gave the mail another one, and the event's names another mail now.
	const { uid } = message;

	await withOAuthLifecycle(
		buildLifecycleDeps(secrets, accountService, ctx.oauth),
		account,
		log,
		async (credentials) => {
			// The source folder can be deleted between enqueue and this sync, leaving
			// a queued event pointing at a gone row. The lookup then throws
			// NotFoundError forever, and on the account's per-group FIFO that head
			// message stalls the whole pipeline (issues #287, #289, #290). A deleted
			// source mailbox makes the move moot, but not the row: left `moving`, it
			// names the destination with a uid from a folder that no longer exists,
			// and nothing else settles it. It is reconciled away, and the destination
			// resync re-projects the message if the MOVE did land there.
			if (source.kind === "gone") {
				const reconciled = await messageService.deleteIfPlacement(messageId, {
					status: message.status,
					mailboxId: message.mailboxId,
					uid: message.uid,
				});
				log.warn(
					{
						metric: "message_move_source_gone",
						accountId,
						messageId,
						mailboxId: sourceMailboxId,
						reconciled,
					},
					"MESSAGE_MOVE not pushed: source mailbox no longer exists (deleted); stale row reconciled",
				);
				await emitMailboxResync(emit, {
					accountId,
					mailboxId: destinationMailboxId,
				});
				return;
			}
			const mailbox = source.mailbox;
			const sourceMailboxPath = mailbox.fullPath;
			const destination = await findMailboxRow(
				mailboxService,
				accountId,
				destinationMailboxId,
			);

			const findMail = mailFinderFor(
				{ messageService, storageService, log },
				account,
				messageId,
			);

			const settleMoved = async (newUid: number): Promise<void> => {
				await messageService.updateUid(messageId, newUid, destinationMailboxId);

				const threadMessage = await threadMessageService.findByMessageId(
					account.accountConfigId,
					messageId,
				);
				if (threadMessage) {
					const args = buildThreadMessageMoveUpdate(
						threadMessage,
						newUid,
						destinationMailboxId,
					);
					await threadMessageService.update(
						threadMessage.accountConfigId,
						threadMessage.threadMessageId,
						args.set,
						{ composites: args.composites },
					);
				}

				log.info(
					{
						messageId,
						oldUid: uid,
						newUid,
						destination: destinationMailboxId,
					},
					"Message moved successfully",
				);
			};

			/**
			 * Put the row back on the pair it was moved off, and say so once.
			 *
			 * `metric` is the routine give-up the guard doc calls never-a-fault:
			 * the user's move was silently dropped, which is worth counting and
			 * not worth waking anyone for. `alert` is the give-up the server did
			 * not settle — the row carries `failed` and an operator adjudicates.
			 */
			const handBackToSource = async (
				syncStatus: MessageItem["syncStatus"],
				signal: { alert: string } | { metric: string },
				reason: string,
			): Promise<void> => {
				const context = {
					...signal,
					accountId,
					messageId,
					uid,
					sourceMailboxId,
					destinationMailboxId,
					receiveCount,
					reason,
				};
				if ("alert" in signal) {
					log.error(
						context,
						"Move given up without a settled placement; row handed back to its source for adjudication",
					);
				} else {
					log.warn(
						context,
						"Move not pushed to the server; row handed back to its source",
					);
				}

				await restoreSourcePlacement(
					{ messageService },
					{
						messageId,
						sourceMailboxId,
						uid,
						syncStatus,
						// Every hand-back this handler makes is a move's. Naming it on
						// the row is what stops the reading pane calling a move that
						// gave up a failed delete (issue #1229).
						abandonedMutation:
							syncStatus === MessageSyncStatus.abandoned
								? MessageMutation.move
								: MessageMutation.none,
					},
				);
			};

			/**
			 * Nothing proves which mail is the row's, and no retry changes that. The
			 * row goes back with its labels and is bound to nothing: a row bound to
			 * another mail would later delete it. Sync finds the mail by content.
			 */
			const giveUpUnproven = (reason: string): Promise<void> =>
				handBackToSource(
					MessageSyncStatus.abandoned,
					{ alert: "message_move_unproven" },
					reason,
				);

			if (!isAcceptedSchemaVersion(event.schemaVersion)) {
				await handBackToSource(
					MessageSyncStatus.abandoned,
					{ alert: "message_move_unknown_schema_version" },
					"event was minted under an unknown contract",
				);
				return;
			}

			if (destination.kind === "gone") {
				await handBackToSource(
					MessageSyncStatus.synced,
					{ metric: "message_move_destination_gone" },
					"destination mailbox no longer exists (deleted)",
				);
				await emitMailboxResync(emit, {
					accountId,
					mailboxId: sourceMailboxId,
				});
				return;
			}
			const destinationMailboxPath = destination.mailbox.fullPath;

			const scope = pool.borrow(account, credentials);

			// The terminal resolver opens the source itself, and its answer now
			// WRITES a placement, so it has to reach IMAP through the same
			// UIDVALIDITY choke point every other outbound operation does. An
			// unguarded probe on a folder that was deleted and recreated finds
			// whatever the server has renumbered onto this uid, reads it as "still
			// at source", and binds the row to a stranger the next permanent delete
			// would expunge.
			const getGuardedConnection = async (): Promise<IImapConnection> =>
				guardConnectionCursor(
					await scope.getConnection(),
					{ mailboxService },
					accountId,
					mailbox,
				);

			// A paused cursor is never acked on the optimistic row: the transition
			// has pointed it at the destination while `uid` still names the source,
			// and that pair strands the row for good — the cursor rebuild matches
			// rows by `(accountConfigId, mailboxId)`, so a row naming the
			// destination is in neither folder's set, and nothing re-enqueues a
			// MESSAGE_MOVE (issue #1203).
			//
			// This move therefore reconciles rather than waits (R2,
			// docs/architecture/imap-mutations.md): the row is settled onto
			// whichever pair the server can be shown to hold, and the resync below
			// plus the source's own cursor rebuild are its repair path.
			//
			// Putting the row back is an undo of this product's own write only where
			// the MOVE provably never left. `commandIssued` says what this round
			// did; `receiveCount` adds what an earlier one may have done and lost
			// with its connection. Inferring the first from the second is what
			// `settlePausedDelete` got wrong — attempt 1 reaches an exhausted settle
			// too, with the MOVE already issued.
			const settlePausedMove = async (
				commandIssued: boolean,
			): Promise<void> => {
				const mayHaveIssued = commandIssued || receiveCount > 1;

				const placement: PausedPlacement = mayHaveIssued
					? await probePausedPlacement(await scope.getConnection(), {
							findMail,
							source: mailbox,
							destination: destination.mailbox,
						})
					: { kind: "at-source" };

				// Settling `moved` on an unproven sighting points the row at mail a
				// later permanent delete would expunge. The row goes back on the source
				// pair carrying `abandoned`: that is the set the source's own cursor
				// rebuild walks and adjudicates by envelope, which is the reconcile path
				// (R2) the destination — not paused, no rebuild coming — does not have.
				if (placement.kind === "unproven") {
					await handBackToSource(
						MessageSyncStatus.abandoned,
						{ alert: "message_move_paused_placement_unproven" },
						placement.reason,
					);
				} else {
					// `gone` lands here with `at-source`: the source pair is the set the
					// rebuild walks, and a row it cannot match against a fresh envelope
					// snapshot is the one thing it reconciles away.
					await handBackToSource(
						MessageSyncStatus.synced,
						{ metric: "message_move_dropped_on_pause" },
						`source mailbox cursor paused, placement ${placement.kind}`,
					);
				}

				await emitMoveResync(emit, {
					accountId,
					sourceMailboxId,
					destinationMailboxId,
				});
			};

			// Cheap frugal skip (epic #1281 invariant 6): a mailbox already known
			// paused never opens a connection on a first delivery. Optimization
			// only — the guardConnectionCursor openBox wrap below is the structural
			// guarantee.
			if (isCursorRebuildNeeded(mailbox.cursorState)) {
				log.info(
					{ accountId, messageId, mailboxId: sourceMailboxId },
					"Mailbox cursor not normal; pausing outbound move this round and settling the row against the server",
				);
				await settlePausedMove(false).finally(() => scope.release());
				return;
			}

			// Flipped the instant the MOVE leaves, so every settle downstream of it
			// knows the server was asked.
			let commandIssued = false;

			await scope
				.getConnection()
				.then((rawConnection) => {
					// Guard at the openBox choke point (epic #1281 invariants 3 & 5):
					// a fresh mismatch trips the mailbox and throws once the SELECT
					// reveals it. The move stays applied locally either way.
					const connection = guardConnectionCursor(
						rawConnection,
						{ mailboxService },
						accountId,
						mailbox,
					);
					return moveThenResync(
						async () => {
							// A cursor rebuild could not tell which mail is the row's own, so
							// no command can name it.
							if (uid === 0) {
								const search = {
									connection: rawConnection,
									mailboxService,
									findMail,
								};
								if (await mayStillExist(search, accountId)) {
									await giveUpUnproven(
										"a cursor rebuild left the row without a UID",
									);
								} else {
									await messageService.deleteIfPlacement(messageId, {
										status: message.status,
										mailboxId: message.mailboxId,
										uid,
									});
								}
								return;
							}

							// Open source mailbox (not read-only)
							await connection.openBox(sourceMailboxPath, false);

							commandIssued = true;
							const result = await connection.moveMessages(
								[uid],
								destinationMailboxPath,
							);
							let newUid = result.uidMap.get(uid);

							// A server without UIDPLUS answers a perfectly successful MOVE
							// with no COPYUID entry, so an empty map is UNCONFIRMED, never
							// evidence the message is gone. The source is asked first: while
							// it holds the mail the MOVE did not happen, and every hit at the
							// destination is an older copy (#1122). Then the destination is
							// asked for the mail before any verdict, exactly as `attemptMove`
							// does. Marking the row `failed` and returning (the behaviour
							// issue #655 opens on) left it `moving`/`failed` with no DLQ entry
							// and no metric, because a handler that returns never redelivers.
							if (!newUid) {
								await connection.openBox(sourceMailboxPath, true);
								const found = (await isMessageGoneFromOpenMailbox(
									connection,
									uid,
								))
									? await findMail(rawConnection, destination.mailbox)
									: undefined;
								if (found?.kind === "Unclear") {
									await giveUpUnproven(
										"the destination holds a mail with the same Message-ID and Date and other content",
									);
									return;
								}
								if (found?.kind !== "Found") {
									throw new Error(
										`Message move unconfirmed (no COPYUID entry, not found at ${destinationMailboxPath}) — retrying`,
									);
								}
								newUid = found.uid;
							}

							await settleMoved(newUid);
						},
						() =>
							emitMoveResync(emit, {
								accountId,
								sourceMailboxId,
								destinationMailboxId,
							}),
					);
				})
				.catch(async (error: unknown) => {
					if (error instanceof MailboxCursorPausedError) {
						log.info(
							{
								accountId,
								messageId,
								mailboxId: sourceMailboxId,
								cursorState: error.state,
							},
							"Mailbox cursor not normal; pausing outbound move this round and settling the row against the server",
						);
						await settlePausedMove(commandIssued);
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
						// created. Kept unconditional past the attempt budget: the
						// destination now exists, so the record is worth redriving from
						// the DLQ, and the terminal resolver has nothing to settle — it
						// would find the message exactly where it started.
						throw error;
					}

					if (receiveCount < config.attempts.messageMove) {
						// Transient move failure — expected (connections drop). No
						// alarm; queue redelivery retries, and `failed` marks the row
						// as unsettled meanwhile. It is not a terminal signal: only the
						// resolver below settles anything.
						await messageService.transitionPlacement(
							messageId,
							{ status: MessageStatus.moving },
							{ syncStatus: MessageSyncStatus.failed },
						);
						throw error;
					}

					// Redelivery budget exhausted: resolve into exactly one of the two
					// terminal outcomes instead of dead-lettering with no diagnosis,
					// and never by inferring the server's state from our own failures.
					const settled = await resolveExhaustedMessageMoveFailure(
						{ messageService, log },
						{
							placement: {
								status: message.status,
								mailboxId: message.mailboxId,
								uid,
							},
							accountId,
							accountConfigId: account.accountConfigId,
							messageId,
							sourceMailboxId,
							uid,
							sourceMailboxPath,
							getConnection: getGuardedConnection,
						},
					).catch(async (settleError: unknown) => {
						// The guarded probe found a mailbox whose UIDVALIDITY has moved.
						// Nothing may be settled off a uid on a dead axis, and the pause
						// is the routine skip `guardMailboxCursor` documents, not a fault
						// to re-throw out of this catch. The row is still settled, on the
						// identity axis instead: `settlePausedMove` asks for the mail
						// itself, which a UIDVALIDITY change does not invalidate.
						if (settleError instanceof MailboxCursorPausedError) {
							log.info(
								{
									accountId,
									messageId,
									mailboxId: sourceMailboxId,
									cursorState: settleError.state,
								},
								"Mailbox cursor not normal; settling the exhausted move by asking the server for the mail",
							);
							await settlePausedMove(commandIssued);
							return null;
						}
						throw settleError;
					});

					if (!settled) return;

					if (settled.outcome === "broken") {
						// Terminal and never re-thrown, so the handler-outcome series
						// records this record as a success. Counted here or it is
						// invisible.
						metrics.imapFailure("MESSAGE_MOVE_EXHAUSTED", "other", 1);
						log.error(
							{ error: errorMessage },
							"Message move retry exhausted; message still exists at its source",
						);
					}

					// Both verdicts end in a row the server has contradicted, so this
					// move reconciles rather than waits (R2). RECONCILED, the local rows
					// are gone and whichever folder actually holds the message
					// re-projects it with the server's own UID. BROKEN, the row has just
					// been put back at the source the server confirmed, and the resync
					// is what carries any drift either folder has picked up since.
					await emitMoveResync(emit, {
						accountId,
						sourceMailboxId,
						destinationMailboxId,
					});
					// Terminal — never re-thrown, so the caller acks either way.
				})
				.finally(() => scope.release());
		},
	);
};
