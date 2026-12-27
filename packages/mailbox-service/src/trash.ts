import { createHash, randomUUID } from "node:crypto";
import { type MessageItem, QUEUE_BATCH_LIMIT } from "@remit/data-ports";
import {
	ConflictError,
	FolderRoleUnresolvedError,
} from "@remit/data-ports/errors";
import {
	type FolderRoleUnresolvedReason,
	NO_TRASH_FOLDER_REASON,
	type RoleResolution,
	STALE_TRASH_FOLDER_REASON,
	type TrashAssuranceLevel,
	trashMailboxAt,
	UNCONFIRMED_TRASH_FOLDER_REASON,
} from "@remit/data-ports/folder-role";
import {
	CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
	type EmptyTrashEvent,
	type MessageDeleteEventV3 as MessageDeleteEvent,
	PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
} from "@remit/data-ports/mutation-events";
import {
	CanonicalMailboxRole,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	asOneFault,
	PlacementChange,
	queueMessage,
} from "./placement-change.js";
import { awaitsOwnErase, uidMailboxIdOf } from "./placement-settled.js";

/**
 * What a delete batch left alone: a row whose placement changed between the
 * read that decided this delete and the mark that recorded it, which belongs to
 * whoever changed it (docs/architecture/imap-mutations.md R3), a row already in
 * Trash that the caller did not ask to erase, a row whose delete failed and was
 * undone, and a message that is gone. Named because the client removed it
 * optimistically, and a row that reappears unexplained is a failure the user
 * cannot act on.
 */
/** A message that changed folder. */
export interface MovedMessage {
	messageId: string;
	/** The folder it was in before. */
	mailboxId: string;
	/** Absent for a message in no conversation. */
	threadId?: string;
	/** The Trash folder, when that is where the message is now. */
	trashMailboxId?: string;
}

export interface DeleteMessagesOutcome {
	refusedMessageIds: string[];
	/** The messages moved to Trash. Empty for a permanent delete. */
	trashed: MovedMessage[];
	/** Of a move or an erase that failed on the way out, and could not be undone. */
	delayedMessageIds: string[];
}

/** Undo a write whose event never left, then fail with the queue's error. */
const handBackThenThrow = async (
	fault: unknown,
	handBack: () => Promise<void>,
): Promise<never> => {
	await handBack().catch((undoFault: unknown) => {
		throw asOneFault([fault, undoFault]);
	});
	throw fault;
};

/**
 * The account resolves no Trash folder, so a move-to-Trash delete has nowhere
 * to put the mail and an Empty Trash has nothing it may empty. A designed,
 * user-facing outcome carrying its own text and a 409 the backend returns
 * verbatim: the absence of a Trash folder is a blocker the user resolves by
 * appointing one, never a licence to expunge.
 */
export class NoTrashMailboxError extends FolderRoleUnresolvedError {
	name = "NoTrashMailboxError";

	constructor(accountId: string) {
		super(
			NO_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"none",
			accountId,
		);
	}
}

/**
 * The folder the user appointed as Trash is gone from the server. Distinct from
 * having no Trash at all: there is a decision on file, and the repair is to
 * point it at a folder that exists — not to let reader pick one instead.
 */
export class StaleTrashAppointmentError extends FolderRoleUnresolvedError {
	name = "StaleTrashAppointmentError";

	constructor(accountId: string) {
		super(
			STALE_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"stale",
			accountId,
		);
	}
}

/**
 * A folder resolves as Trash by its name alone. Enough to move mail into,
 * never enough to empty — raised by Empty Trash.
 */
export class UnconfirmedTrashMailboxError extends FolderRoleUnresolvedError {
	name = "UnconfirmedTrashMailboxError";

	constructor(accountId: string) {
		super(
			UNCONFIRMED_TRASH_FOLDER_REASON,
			CanonicalMailboxRole.Trash,
			"unconfirmed",
			accountId,
		);
	}
}

/**
 * The person agreed to erase other messages than Trash holds now. Nothing was
 * marked or queued, and the caller puts the question again.
 */
export class TrashChangedError extends ConflictError {
	name = "TrashChangedError";

	constructor() {
		super(
			"Trash holds other messages than the ones that were confirmed, so nothing was erased",
		);
		this.publicApiError = { code: "trash_changed" };
	}
}

const REFUSAL_BY_REASON: Record<
	FolderRoleUnresolvedReason,
	new (
		accountId: string,
	) => FolderRoleUnresolvedError
> = {
	none: NoTrashMailboxError,
	stale: StaleTrashAppointmentError,
	unconfirmed: UnconfirmedTrashMailboxError,
};

/** The coded 409 for one refusal reason. The only place a reason becomes an error. */
const trashRefusal = (
	reason: FolderRoleUnresolvedReason,
	accountId: string,
): FolderRoleUnresolvedError => new REFUSAL_BY_REASON[reason](accountId);

/**
 * The Trash folder a verb may act on at the assurance it demands, or the coded
 * refusal naming which of the three reasons stopped it. Every Trash gate goes
 * through here — the delete and the expunge — so no two of them can tell a
 * user different things about the same account.
 */
export const requireTrashMailbox = <T>(
	resolution: RoleResolution<T>,
	level: TrashAssuranceLevel,
	accountId: string,
): T => {
	const outcome = trashMailboxAt(resolution, level);
	if (outcome.allowed) return outcome.mailbox;
	throw trashRefusal(outcome.reason, accountId);
};

/**
 * Options for delete operations
 */
export interface DeleteOptions {
	/** Erase the messages, whichever folder they are in, instead of moving them to Trash. Default: false */
	permanent?: boolean;
	/** The folder the caller decided the delete in. A message that has left it is refused. */
	expectedMailboxId?: string;
	/** Refuse a permanent delete of a message that is not in Trash. */
	onlyInTrash?: boolean;
}

/** What an Empty Trash would erase now. */
export interface TrashContents {
	trashMailboxId: string;
	messageCount: number;
	/** Stands for exactly the counted messages. */
	confirmation: string;
	/** Messages on their way into Trash. A confirmed Empty Trash leaves them. */
	arrivingCount: number;
}

const isErasedByEmptyTrash = (
	message: MessageItem,
	trashMailboxId: string,
): boolean =>
	uidMailboxIdOf(message) === trashMailboxId && !awaitsOwnErase(message);

/** Whether an earlier Empty Trash marked this message, one of those it erases. */
const isMarked = ({ status }: MessageItem): boolean =>
	status === MessageStatus.deleting;

/**
 * Stands for exactly these messages, so that a yes about three messages never
 * erases three others. Its length does not grow with their number.
 */
export const confirmationOf = (messageIds: readonly string[]): string => {
	const hash = createHash("sha256").update([...messageIds].sort().join(" "));
	return `${messageIds.length}-${hash.digest("hex").slice(0, 16)}`;
};

/**
 * The messages a person agreed to erase, or nothing when Trash holds others now.
 *
 * The question leaves out mail that an earlier press marked. The same yes comes
 * again when its answer was lost, and by then that press has marked all of its
 * messages, or some when it was cut off. Mail that came later is in neither case
 * one of them, so it stays.
 */
const confirmedMessages = (
	erasable: readonly MessageItem[],
	confirmation: string,
): readonly MessageItem[] | undefined => {
	const unmarked = erasable.filter((message) => !isMarked(message));
	const marked = erasable.filter(isMarked);
	return [unmarked, erasable, ...(marked.length > 0 ? [marked] : [])].find(
		(messages) =>
			confirmation ===
			confirmationOf(messages.map(({ messageId }) => messageId)),
	);
};

/** Moves messages to Trash and erases them: first the local rows, then the job for the mail server. */
export class TrashService extends PlacementChange {
	/**
	 * Delete a message. By default moves to Trash.
	 *
	 * @param messageId - Message to delete
	 * @param accountId - Account ID
	 * @param options - Delete options (permanent, expectedMailboxId, onlyInTrash)
	 */
	deleteMessage = async (
		accountConfigId: string,
		messageId: string,
		accountId: string,
		options: DeleteOptions = {},
	): Promise<DeleteMessagesOutcome> =>
		this.deleteMessages(accountConfigId, [messageId], accountId, options);

	/**
	 * Delete multiple messages using batch operations.
	 *
	 * Moves them to Trash unless `permanent` is set. A message already in Trash
	 * is then refused, never erased: the caller's list can be older than the row,
	 * so a message another client trashed still shows in the inbox it was deleted
	 * from, and being in Trash says nothing about what the user asked for.
	 *
	 * @param messageIds - Messages to delete
	 * @param accountId - Account ID
	 * @param options - Delete options (permanent, expectedMailboxId, onlyInTrash)
	 */
	deleteMessages = async (
		accountConfigId: string,
		messageIds: string[],
		accountId: string,
		options: DeleteOptions = {},
	): Promise<DeleteMessagesOutcome> => {
		// Ahead of the Trash gates below, which compare `mailboxId` against the
		// Trash folder: an in-flight move makes that comparison answer for a
		// folder the message has not reached.
		const messages = await this.settledPlacements(messageIds, accountId);
		const present = new Set(messages.map((message) => message.messageId));
		const gone = messageIds.filter((id) => !present.has(id));
		if (messages.length === 0) {
			return { refusedMessageIds: gone, trashed: [], delayedMessageIds: [] };
		}

		// Get unique mailbox IDs and batch fetch mailboxes
		const uniqueMailboxIds = [...new Set(messages.map((m) => m.mailboxId))];
		const mailboxes = await this.mailboxService.get(
			accountId,
			uniqueMailboxIds,
		);
		const mailboxMap = new Map(mailboxes.map((m) => [m.mailboxId, m]));

		// A permanent delete is only ever what the caller explicitly asked for.
		// Everything else is a move to Trash, and a Trash folder that does not
		// resolve blocks it — the user was asked "move to Trash?" and expunging
		// their mail instead is unrecoverable and answers a question nobody put
		// to them. Thrown before any local write or event, so the server and the
		// projection are both left untouched.
		const trashGate =
			options.permanent === true
				? null
				: trashMailboxAt(
						await this.mailboxSpecialUseService.resolveTrashRole(accountId),
						"resolved",
					);

		if (trashGate && !trashGate.allowed) {
			this.log.error(
				{ accountId, messageCount: messages.length, reason: trashGate.reason },
				"Refused to delete: this account's Trash is unresolved",
			);
			throw trashRefusal(trashGate.reason, accountId);
		}

		const trashMailbox = trashGate ? trashGate.mailbox : null;

		const erasedFrom =
			options.permanent === true && options.onlyInTrash
				? requireTrashMailbox(
						await this.mailboxSpecialUseService.resolveTrashRole(accountId),
						"confirmed",
						accountId,
					).mailboxId
				: undefined;
		const decidedIn = [options.expectedMailboxId, erasedFrom].filter(
			(mailboxId) => mailboxId !== undefined,
		);

		// Group messages by operation type
		type DeleteEntry = {
			messageId: string;
			message: { mailboxId: string; uid: number };
			sourceMailbox: {
				mailboxId: string;
				fullPath: string;
				uidValidity: number;
			};
		};
		const moveToTrashMessages: DeleteEntry[] = [];
		const permanentDeleteMessages: DeleteEntry[] = [];

		// Rows this delete never claimed. Reported rather than skipped in silence:
		// the client removed them optimistically, and a row that reappears with
		// nothing said is the dead-button failure again (#1229).
		const refused: string[] = [];
		const trashed: MovedMessage[] = [];

		for (const message of messages) {
			const sourceMailbox = mailboxMap.get(message.mailboxId);
			if (!sourceMailbox) {
				// The folder lookup is scoped to one account, so a selection that
				// spans accounts — the daily brief lists every account's mail —
				// leaves this row's mailbox unresolved. Nothing about it was
				// written and no event was enqueued, so it is a refusal like any
				// other; dropping it silently answered "deleted" over a message
				// still sitting where it was.
				refused.push(message.messageId);
				this.log.info(
					{ accountId, messageId: message.messageId },
					"Refused delete: this message's folder does not belong to this account",
				);
				continue;
			}

			if (decidedIn.some((mailboxId) => mailboxId !== message.mailboxId)) {
				refused.push(message.messageId);
				this.log.info(
					{ accountId, messageId: message.messageId },
					"Refused delete: this message left the folder the delete was decided in",
				);
				continue;
			}

			if (message.mailboxId === trashMailbox?.mailboxId) {
				refused.push(message.messageId);
				this.log.info(
					{ accountId, messageId: message.messageId },
					"Refused delete: this message is already in Trash and the request did not ask to erase it",
				);
				continue;
			}

			const entry = {
				messageId: message.messageId,
				message: { mailboxId: message.mailboxId, uid: message.uid },
				sourceMailbox: {
					mailboxId: sourceMailbox.mailboxId,
					fullPath: sourceMailbox.fullPath,
					uidValidity: sourceMailbox.uidValidity,
				},
			};

			if (trashMailbox) {
				moveToTrashMessages.push(entry);
			} else {
				permanentDeleteMessages.push(entry);
			}
		}

		const events: MessageDeleteEvent[] = [];
		const broken: MessageDeleteEvent[] = [];
		const faults: unknown[] = [];
		// A row that fails leaves the others alone: a row marked before it still
		// needs its event. `claim` marks the row and answers with the writes that
		// follow from the mark, or with nothing when the row was not there to
		// mark. Only a failure in those writes leaves a mark of ours to undo.
		const mark = async (
			event: MessageDeleteEvent,
			claim: () => Promise<(() => Promise<void>) | undefined>,
		): Promise<void> => {
			const claimed = await claim().then(
				(followUp) => ({ followUp }),
				(fault: unknown) => ({ fault }),
			);
			if ("fault" in claimed) {
				faults.push(claimed.fault);
				refused.push(event.messageId);
				return;
			}
			if (!claimed.followUp) {
				refused.push(event.messageId);
				this.log.info(
					{ accountId, messageId: event.messageId },
					"Refused delete: this message's placement changed after it was read",
				);
				return;
			}
			await claimed.followUp().then(
				() => {
					events.push(event);
				},
				(fault: unknown) => {
					faults.push(fault);
					broken.push(event);
				},
			);
		};

		// Process move to trash
		if (trashMailbox && moveToTrashMessages.length > 0) {
			// Every message in the batch shares the config, so its Junk and Trash
			// folders resolve once rather than once per message.
			const configJunkRoles =
				await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
					accountConfigId,
				);
			for (const { messageId, message, sourceMailbox } of moveToTrashMessages) {
				const event: MessageDeleteEvent = {
					type: "MESSAGE_DELETE",
					schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
					eventId: randomUUID(),
					timestamp: Date.now(),
					accountId,
					messageId,
					mailboxId: sourceMailbox.mailboxId,
					uid: message.uid,
					operation: "move_to_trash",
					destinationMailboxId: trashMailbox.mailboxId,
				};
				await mark(event, async () => {
					const thread = await this.threadMessageService.findByMessageId(
						accountConfigId,
						messageId,
					);
					trashed.push({
						messageId,
						mailboxId: sourceMailbox.mailboxId,
						threadId: thread?.threadId,
						trashMailboxId: trashMailbox.mailboxId,
					});
					// The optimistic write is a transition off the row this call read
					// (imap-mutations R3). Several folder lookups stand between the read
					// and here, and PLACEMENT_MOVE_PUSH runs on a queue this account's
					// FIFO group does not order, so the row can settle onto a different
					// folder and uid in between. Writing anyway would stamp `moving` and
					// the OLD uid over the new placement, and the event would name a uid
					// the source no longer holds — a delete aimed at whatever message has
					// since taken that number.
					const marked = await this.messageService.transitionPlacement(
						messageId,
						{
							// `active`, not whatever the row was read as: a row already
							// `moving` or `deleting` is mid-mutation, and marking it again
							// would enqueue a second event against the same uid.
							status: MessageStatus.active,
							mailboxId: message.mailboxId,
							uid: message.uid,
							stayingMailboxIds: [message.mailboxId, trashMailbox.mailboxId],
						},
						{
							mailboxId: trashMailbox.mailboxId,
							status: MessageStatus.moving,
							syncStatus: MessageSyncStatus.pending,
							abandonedMutation: MessageMutation.none,
							originalMailboxId: sourceMailbox.mailboxId,
							originalUid: message.uid,
						},
					);
					if (!marked) return undefined;
					return async () => {
						if (thread) await this.relist(thread, trashMailbox.mailboxId);
						await this.addressService.reconcileJunkOnlyForMessage(
							messageId,
							configJunkRoles,
						);
					};
				});
			}

			this.log.info(
				{
					count: moveToTrashMessages.length,
					trashMailboxId: trashMailbox.mailboxId,
				},
				"Moved messages to trash (local)",
			);
		}

		// Process permanent deletes
		for (const {
			messageId,
			message,
			sourceMailbox,
		} of permanentDeleteMessages) {
			const event: MessageDeleteEvent = {
				type: "MESSAGE_DELETE",
				schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
				eventId: randomUUID(),
				timestamp: Date.now(),
				accountId,
				messageId,
				mailboxId: sourceMailbox.mailboxId,
				uid: message.uid,
				operation: "permanent_delete",
				uidValidity: sourceMailbox.uidValidity,
			};
			await mark(event, async () => {
				// A transition off the row this call read, like the trash path above
				// (imap-mutations R3). The expunge is aimed at a specific uid in a
				// specific folder, so a row that has moved since the read must not be
				// marked for it: a restore out of Trash settling in between would be
				// overwritten with `deleting`, and the event would carry the uid Trash
				// no longer holds.
				const marked = await this.messageService.transitionPlacement(
					messageId,
					{
						// `active` for the same reason as the trash path above: a second
						// press on a row already `deleting` would enqueue a duplicate
						// expunge rather than refusing.
						status: MessageStatus.active,
						mailboxId: message.mailboxId,
						uid: message.uid,
					},
					{
						status: MessageStatus.deleting,
						syncStatus: MessageSyncStatus.pending,
						// Tells this mark from Empty Trash's, which carries `none`.
						abandonedMutation: MessageMutation.delete,
					},
				);
				if (!marked) return undefined;
				// Hidden here and removed by the worker once the mail is erased, so no
				// list shows a message that is on its way out (issue #212). The rows
				// stay because the erase can still find that the mail has left: they
				// are what shows it again, and what the cursor rebuild finds it by.
				return async () => {
					await this.hideThreadMessages(accountConfigId, messageId);
				};
			});
		}

		if (permanentDeleteMessages.length > 0) {
			this.log.info(
				{ count: permanentDeleteMessages.length },
				"Marked messages for permanent deletion (local)",
			);
		}

		const enqueued = await this.sendEventsBatch(events);
		broken.push(...enqueued.unsent);
		faults.push(...enqueued.faults);

		const delayedMessageIds: string[] = [];
		for (const event of broken) {
			const undone = await this.handBack(accountConfigId, {
				messageId: event.messageId,
				sourceMailboxId: event.mailboxId,
				uid: event.uid,
				mark:
					event.destinationMailboxId === undefined
						? {
								status: MessageStatus.deleting,
								// A worker that began to erase says otherwise.
								syncStatus: MessageSyncStatus.pending,
								abandonedMutation: MessageMutation.delete,
								mailboxId: event.mailboxId,
							}
						: {
								status: MessageStatus.moving,
								abandonedMutation: MessageMutation.none,
								mailboxId: event.destinationMailboxId,
							},
			});
			if (undone.state === "NotDone") refused.push(event.messageId);
			if (undone.state === "Stuck") {
				delayedMessageIds.push(event.messageId);
				faults.push(undone.fault);
			}
		}
		if (faults.length > 0) {
			if (refused.length === messages.length) throw asOneFault(faults);
			this.log.error(
				{
					accountId,
					failed: broken.length,
					delayedMessageIds,
					error: asOneFault(faults),
				},
				"Delete accepted in part",
			);
		}

		return {
			refusedMessageIds: [...gone, ...refused],
			trashed: trashed.filter(({ messageId }) => !refused.includes(messageId)),
			delayedMessageIds,
		};
	};

	private readTrash = async (
		mailboxId: string,
	): Promise<{ rows: MessageItem[]; erasable: MessageItem[] }> => {
		const rows = await this.messageService.listAllByMailbox(mailboxId);
		return {
			rows,
			erasable: rows.filter((message) =>
				isErasedByEmptyTrash(message, mailboxId),
			),
		};
	};

	/**
	 * What an Empty Trash would erase now, so a caller can ask the person about
	 * it first. Mail that an earlier one marked is on its way out and not counted.
	 * Changes nothing, and refuses as {@link emptyTrash} does.
	 */
	trashContents = async (accountId: string): Promise<TrashContents> => {
		const { mailboxId } = requireTrashMailbox(
			await this.mailboxSpecialUseService.resolveTrashRole(accountId),
			"confirmed",
			accountId,
		);
		const { rows, erasable } = await this.readTrash(mailboxId);
		const messageIds = erasable
			.filter((message) => !isMarked(message))
			.map(({ messageId }) => messageId);
		return {
			trashMailboxId: mailboxId,
			messageCount: messageIds.length,
			confirmation: confirmationOf(messageIds),
			arrivingCount: rows.filter(
				(message) => uidMailboxIdOf(message) !== mailboxId,
			).length,
		};
	};

	/**
	 * Empty the Trash mailbox: an EXPUNGE of everything in it, with no undo.
	 *
	 * Demands confirmed evidence: an appointed, detected or server-flagged folder.
	 * Never an ambiguous proposal or the fallback behind a stale appointment. A user
	 * with an ordinary folder called `Deleted` would otherwise lose its contents
	 * permanently. Each of the three ways that evidence can be absent refuses
	 * under its own reason, so the surface can name the remedy instead of
	 * offering a silent no-op.
	 *
	 * Reports the rows it marked, read once here, so the number the caller shows
	 * a user is the number this operation acted on. Pressed twice before the
	 * worker runs it re-marks the same rows and reports the same number: the
	 * folder really does still hold them, and the second expunge finds nothing
	 * to do.
	 *
	 * @param confirmation - From {@link trashContents}: the messages the person
	 *   agreed to erase. When Trash holds others by now, nothing changes and this
	 *   throws {@link TrashChangedError}. Every other message stays, also one that
	 *   reaches Trash before the worker runs.
	 */
	emptyTrash = async (
		accountConfigId: string,
		accountId: string,
		confirmation?: string,
	): Promise<{ deletedCount: number }> => {
		const trashMailbox = requireTrashMailbox(
			await this.mailboxSpecialUseService.resolveTrashRole(accountId),
			"confirmed",
			accountId,
		);

		// The identity the user consented to, carried on the event so the worker
		// can tell this folder from a different one that has since taken over its
		// path. Read here rather than re-read there: the value at consent time is
		// the whole point, and the stored row is rewritten by every sync.
		const { uidValidity: trashUidValidity } = await this.mailboxService.get(
			accountId,
			trashMailbox.mailboxId,
		);

		// Reconciles, never waits (imap-mutations R2). A row whose move into
		// Trash has not settled names this folder while still carrying the SOURCE
		// folder's uid, and marking it `deleting` overwrites the only marker that
		// says so: its own MESSAGE_MOVE then reads the row as settled and returns
		// without moving anything, and the worker's expunge binds that borrowed
		// uid against whatever Trash really holds at it. Left as it stands, that
		// move settles the row on its own. With a confirmation the message then
		// stays in Trash. Without one it goes with the rest of this same press when
		// it is there by the time the sweep runs, and the count below is one short
		// of what the sweep ends up removing.
		//
		// `uidMailboxIdOf`, the same question the sweep asks (#1217).
		// The binding form reads `status` too, and `status` is exactly what this
		// mark is about to overwrite, so the two halves of one gate would have
		// disagreed the moment the mark landed.
		//
		// A message with a permanent delete of its own keeps that delete's mark.
		const { rows, erasable } = await this.readTrash(trashMailbox.mailboxId);

		// Compared with the read the marks below are taken from, so no message
		// can slip in between.
		const isConfirmed = confirmation !== undefined;
		const candidates = isConfirmed
			? confirmedMessages(erasable, confirmation)
			: erasable;
		if (!candidates) throw new TrashChangedError();

		// Each mark is a transition off the row as it was just read
		// (imap-mutations R3), not a blind write onto a snapshot. The rows are
		// held by nothing between the listing and here, and PLACEMENT_MOVE_PUSH
		// runs on a standard queue that this account's FIFO group does not order,
		// so a row can move out from under the sweep. A lost predicate means
		// another lane won: the row is left alone and not counted, rather than
		// marked `deleting` for an expunge that would bind somebody else's uid.
		const messages: MessageItem[] = [];
		const undo: Array<() => Promise<void>> = [];
		for (const message of candidates) {
			const marked = await this.messageService.transitionPlacement(
				message.messageId,
				{
					status: message.status,
					abandonedMutation: message.abandonedMutation,
					mailboxId: message.mailboxId,
					uid: message.uid,
				},
				{
					status: MessageStatus.deleting,
					syncStatus: MessageSyncStatus.pending,
					abandonedMutation: MessageMutation.none,
				},
			);
			if (!marked) {
				this.log.info(
					{ accountId, messageId: message.messageId },
					"Empty Trash skipped a message whose placement changed while the folder was being read",
				);
				continue;
			}
			messages.push(marked);
			const wasDeleted = await this.hideThreadMessages(
				accountConfigId,
				message.messageId,
			);
			undo.push(async () => {
				const { mailboxId, uid } = message;
				await this.messageService.transitionPlacement(
					message.messageId,
					{
						status: MessageStatus.deleting,
						abandonedMutation: MessageMutation.none,
						mailboxId,
						uid,
					},
					{
						status: message.status,
						syncStatus: message.syncStatus,
						abandonedMutation: message.abandonedMutation,
						...(wasDeleted ? {} : { listedAt: { mailboxId, uid } }),
					},
				);
			});
		}

		this.log.info(
			{
				accountId,
				trashMailboxId: trashMailbox.mailboxId,
				count: messages.length,
				skipped: rows.length - messages.length,
			},
			"Marked all trash messages for deletion (local)",
		);

		// Enqueue single event for worker to handle batch
		const event: EmptyTrashEvent = {
			type: "EMPTY_TRASH",
			schemaVersion: isConfirmed
				? CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION
				: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			trashMailboxId: trashMailbox.mailboxId,
			trashUidValidity,
		};

		await this.enqueueEvent(event).catch((fault: unknown) =>
			handBackThenThrow(fault, async () => {
				for (const restore of undo) await restore();
			}),
		);

		return { deletedCount: messages.length };
	};

	/**
	 * Hide every ThreadMessage row that points at this messageId, and answer
	 * whether they were all hidden before.
	 *
	 * A row is keyed by (threadId, messageId), so this is one row in practice —
	 * a message filed in several folders keeps a single row, because its
	 * messageId is derived from the Message-ID header and not from the mailbox.
	 * The query stays a list because the key permits more than one thread per
	 * message and nothing enforces otherwise.
	 */
	private hideThreadMessages = async (
		accountConfigId: string,
		messageId: string,
	): Promise<boolean> => {
		const rows = await this.threadMessageService.findAllByMessageId(
			accountConfigId,
			messageId,
		);
		for (const row of rows) {
			await this.threadMessageService.update(
				row.accountConfigId,
				row.threadMessageId,
				{ isDeleted: true },
				{
					// Composites contain CURRENT values for condition checking
					composites: {
						sentDate: row.sentDate,
						mailboxId: row.mailboxId,
						isRead: row.isRead,
						isDeleted: row.isDeleted,
						hasStars: row.hasStars,
						hasAttachment: row.hasAttachment,
					},
				},
			);
		}
		this.log.info(
			{ messageId, rows: rows.length },
			"Hid the message's ThreadMessage rows",
		);
		return rows.every((row) => row.isDeleted);
	};

	/**
	 * Send events in batches of at most {@link QUEUE_BATCH_LIMIT}, up to the
	 * first failure. A batch send can succeed while refusing some of its entries.
	 */
	private sendEventsBatch = async (
		events: MessageDeleteEvent[],
	): Promise<{ unsent: MessageDeleteEvent[]; faults: unknown[] }> => {
		for (let i = 0; i < events.length; i += QUEUE_BATCH_LIMIT) {
			const batch = events.slice(i, i + QUEUE_BATCH_LIMIT);
			const sent = await this.queue
				.sendBatch(batch.map((event) => queueMessage(event)))
				.then(
					(result) => ({ refused: result.refused }),
					(fault: unknown) => ({ fault }),
				);
			if ("fault" in sent) {
				return { unsent: events.slice(i), faults: [sent.fault] };
			}
			if (sent.refused.size > 0) {
				const refused = batch.filter((_, idx) => sent.refused.has(idx));
				return {
					unsent: [...refused, ...events.slice(i + QUEUE_BATCH_LIMIT)],
					faults: [
						new Error(
							`The queue refused ${refused.length} of ${events.length} delete event(s)`,
						),
					],
				};
			}
		}

		if (events.length > 0) {
			this.log.info({ count: events.length }, "Enqueued message events batch");
		}
		return { unsent: [], faults: [] };
	};
}
