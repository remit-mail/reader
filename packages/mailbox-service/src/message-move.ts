import { createHash, randomUUID } from "node:crypto";
import {
	type FifoQueueMessage,
	type FifoQueueProducer,
	type IAddressRepository,
	type IMailboxRepository,
	type IMailboxSpecialUseRepository,
	type IMessageRepository,
	type IThreadMessageRepository,
	type MailboxItem,
	type MessageItem,
	QUEUE_BATCH_LIMIT,
	type ThreadMessageItem,
} from "@remit/data-ports";
import {
	ConflictError,
	FolderRoleUnresolvedError,
	isNotFoundError,
	MailboxNotSettledError,
	MessagePlacementUnsettledError,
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
import { deriveCopyMessageIds } from "@remit/data-ports/id";
import {
	CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
	type EmptyTrashEvent,
	type MessageCopyEventV3 as MessageCopyEvent,
	type MessageDeleteEventV3 as MessageDeleteEvent,
	type MessageMoveEventV3 as MessageMoveEvent,
	PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
} from "@remit/data-ports/mutation-events";
import {
	CanonicalMailboxRole,
	MailboxSyncStatus,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { settledFolder } from "./ownership.js";
import {
	awaitsOwnErase,
	lacksSource,
	placementBindingOf,
	sourcesOfWaitingCopies,
	uidMailboxIdOf,
	waitForPlacementToSettle,
} from "./placement-settled.js";
import { restoreSourcePlacement } from "./restore-source-placement.js";

/** Nothing starts into or out of a folder whose delete is recorded (D13). */
const refuseDeleting = (folders: readonly MailboxItem[]): void => {
	for (const folder of folders) {
		if (folder.syncStatus !== MailboxSyncStatus.deleting) continue;
		const settled = settledFolder(folder);
		if (settled.ok) continue;
		throw new MailboxNotSettledError(
			settled.refusal.message,
			folder.mailboxId,
			folder.syncStatus,
		);
	}
};

/**
 * What a delete batch left alone: a row whose placement changed between the
 * read that decided this delete and the mark that recorded it, which belongs to
 * whoever changed it (docs/architecture/imap-mutations.md R3), a row already in
 * Trash that the caller did not ask to erase, a row whose delete failed and was
 * undone, and a message that is gone. Named because the client removed it
 * optimistically, and a row that reappears unexplained is a failure the user
 * cannot act on.
 */
export interface DeleteMessagesOutcome {
	refusedMessageIds: string[];
	/** The messages moved to Trash. Empty for a permanent delete. */
	trashed: MovedMessage[];
	/** As {@link MoveMessagesOutcome.delayedMessageIds}, for an erase as well. */
	delayedMessageIds: string[];
}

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

/** A row this request marked for a move or delete, and what it said before. */
interface MarkedRow {
	messageId: string;
	sourceMailboxId: string;
	uid: number;
	/** What this request wrote, so that nobody else's mark is undone. */
	mark: Pick<MessageItem, "status" | "abandonedMutation" | "mailboxId"> &
		Partial<Pick<MessageItem, "syncStatus">>;
	movedByRemit?: boolean;
}

/**
 * What became of a move or delete after undoing its mark. `Done`: another
 * process carried it out or took it over. `Stuck`: the row still carries the
 * mark, and no event is on its way.
 */
type HandBack =
	| { state: "NotDone" }
	| { state: "Done" }
	| { state: "Stuck"; fault: unknown };

/** A move that failed on the way, while the message leaves its folder after all. */
class MoveNotUndoneError extends AggregateError {
	constructor(
		readonly moved: MovedMessage,
		readonly state: "Done" | "Stuck",
		faults: unknown[],
	) {
		super(
			faults,
			`The move of message ${moved.messageId} failed and was not undone`,
		);
	}
}

const asOneFault = (faults: unknown[]): unknown =>
	faults.length === 1
		? faults[0]
		: new AggregateError(faults, "More than one step of this change failed");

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

export type MessageMoveQueueEvent =
	| MessageDeleteEvent
	| MessageMoveEvent
	| EmptyTrashEvent
	| MessageCopyEvent;

const queueMessage = (
	event: MessageMoveQueueEvent,
): FifoQueueMessage<MessageMoveQueueEvent> => ({
	body: event,
	groupId: event.accountId,
	deduplicationId: event.eventId,
});

/**
 * Logger interface
 */
export interface MessageMoveLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
	warn?(obj: Record<string, unknown>, msg: string): void;
}

const noopLogger: MessageMoveLogger = {
	info: () => {},
	error: () => {},
};

/**
 * Configuration for MessageMoveService
 */
export interface MessageMoveConfig {
	messageService: IMessageRepository;
	mailboxService: IMailboxRepository;
	mailboxSpecialUseService: IMailboxSpecialUseRepository;
	threadMessageService: IThreadMessageRepository;
	addressService: IAddressRepository;
	queue: FifoQueueProducer<MessageMoveQueueEvent>;
	logger?: MessageMoveLogger;
	moveSettleTimeoutMs?: number;
	moveSettlePollMs?: number;
}

const DEFAULT_MOVE_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_MOVE_SETTLE_POLL_MS = 250;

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

export interface MoveOptions {
	/** The folder the caller decided the move in. A message that has left it is refused. */
	expectedMailboxId?: string;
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

export interface MoveMessagesOutcome {
	/**
	 * The messages that were already in the destination or were moved there
	 * locally. The worker still has to move the latter on the mail server.
	 */
	moved: MovedMessage[];
	/**
	 * The moved messages that are on no queue, because the move failed and so did
	 * putting the message back. `redriveStrandedPlacements` sends them again.
	 */
	delayedMessageIds: string[];
	/**
	 * What ended the batch early, after some of it had moved. Only there when a
	 * message stayed behind. Already logged.
	 */
	fault?: unknown;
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

/**
 * Service for moving, copying, and deleting messages.
 *
 * Implements optimistic local-first pattern:
 * 1. Updates local state immediately (Message + ThreadMessage)
 * 2. Enqueues event to SQS for worker to sync to IMAP
 *
 * Following RFC 016 for message deletion and moving.
 */
export class MessageMoveService {
	private messageService: IMessageRepository;
	private mailboxService: IMailboxRepository;
	private mailboxSpecialUseService: IMailboxSpecialUseRepository;
	private threadMessageService: IThreadMessageRepository;
	private addressService: IAddressRepository;
	private queue: FifoQueueProducer<MessageMoveQueueEvent>;
	private log: MessageMoveLogger;
	private moveSettleTimeoutMs: number;
	private moveSettlePollMs: number;

	constructor(config: MessageMoveConfig) {
		this.messageService = config.messageService;
		this.mailboxService = config.mailboxService;
		this.mailboxSpecialUseService = config.mailboxSpecialUseService;
		this.threadMessageService = config.threadMessageService;
		this.addressService = config.addressService;
		this.queue = config.queue;
		this.log = config.logger ?? noopLogger;
		this.moveSettleTimeoutMs =
			config.moveSettleTimeoutMs ?? DEFAULT_MOVE_SETTLE_TIMEOUT_MS;
		this.moveSettlePollMs =
			config.moveSettlePollMs ?? DEFAULT_MOVE_SETTLE_POLL_MS;
	}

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

	/**
	 * Move a message to another mailbox.
	 *
	 * Waits, never reconciles (imap-mutations R2): the folder and uid go to the
	 * server as one pair, and once the worker has moved the destination's own
	 * message at that uid there is no reference left to repair. The person is
	 * looking at the result, so blocking for the sub-second a move takes is the
	 * cheap half; on timeout the move refuses ahead of any local write.
	 *
	 * @param messageId - Message to move
	 * @param destinationMailboxId - Destination mailbox ID
	 * @param accountId - Account ID
	 * @param expectedSourceMailboxId - The folder the caller decided the move in;
	 *   a message that settled anywhere else is refused rather than moved
	 */
	moveMessage = async (
		accountConfigId: string,
		messageId: string,
		destinationMailboxId: string,
		accountId: string,
		expectedSourceMailboxId: string,
	): Promise<void> => {
		const settled = await this.settledPlacement(
			await this.messageService.get(messageId),
			accountId,
		);
		if (settled.mailboxId !== expectedSourceMailboxId) {
			this.log.error(
				{
					accountId,
					messageId,
					expectedSourceMailboxId,
					mailboxId: settled.mailboxId,
					destinationMailboxId,
				},
				"Refused: the message left the folder this move was decided in",
			);
			throw new MessagePlacementUnsettledError(
				`Message ${messageId} was not moved: it left the folder this move was decided in`,
				accountId,
				messageId,
				"in_flight",
			);
		}
		await this.moveSettledMessage(
			accountConfigId,
			settled,
			destinationMailboxId,
			accountId,
		);
	};

	private moveSettledMessage = async (
		accountConfigId: string,
		message: MessageItem,
		destinationMailboxId: string,
		accountId: string,
	): Promise<MovedMessage> => {
		const { messageId, mailboxId } = message;

		// IMAP has no same-mailbox MOVE: the server copies the message, expunges
		// the original and hands back a fresh UID, so a request that asks for the
		// mailbox the message is already in destroys its identity to reach the
		// state it was already in. The requested end state holds, so there is
		// nothing to record as pending and nothing to enqueue. The row is settled
		// by the time this compares, so the folder it names is one the message has
		// actually reached rather than one an in-flight move wrote optimistically.
		if (message.mailboxId === destinationMailboxId) {
			this.log.info(
				{ messageId, mailboxId: destinationMailboxId },
				"Skipping move: message is already in the destination mailbox",
			);
			const [thread, trash] = await Promise.all([
				this.threadMessageService.findByMessageId(accountConfigId, messageId),
				this.mailboxSpecialUseService.findTrashMailbox(accountId),
			]);
			return {
				messageId,
				mailboxId,
				threadId: thread?.threadId,
				trashMailboxId: trash?.mailboxId === mailboxId ? mailboxId : undefined,
			};
		}

		const sourceMailbox = await this.mailboxService.get(
			accountId,
			message.mailboxId,
		);
		const destinationMailbox = await this.mailboxService.get(
			accountId,
			destinationMailboxId,
		);
		refuseDeleting([sourceMailbox, destinationMailbox]);
		const thread = await this.threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		const configJunkRoles =
			await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
				accountConfigId,
			);
		const moved: MovedMessage = {
			messageId,
			mailboxId,
			threadId: thread?.threadId,
			trashMailboxId: configJunkRoles.trashMailboxIds.find(
				(id) => id === destinationMailboxId,
			),
		};
		const undoThenThrow = async (fault: unknown): Promise<never> => {
			const undone = await this.handBack(accountConfigId, {
				messageId,
				sourceMailboxId: mailboxId,
				uid: message.uid,
				mark: {
					status: MessageStatus.moving,
					abandonedMutation: MessageMutation.none,
					mailboxId: destinationMailboxId,
				},
				movedByRemit: message.movedByRemit,
			});
			if (undone.state === "NotDone") throw fault;
			throw new MoveNotUndoneError(
				moved,
				undone.state,
				undone.state === "Stuck" ? [fault, undone.fault] : [fault],
			);
		};

		// The optimistic write is a transition off the row this call read
		// (imap-mutations R3). Several lookups stand between the read and here,
		// and PLACEMENT_MOVE_PUSH runs on a queue this account's FIFO group
		// does not order, so the row can settle onto a different folder and uid in
		// between. A blind write would stamp `moving` and the OLD uid over that
		// placement, leaving a pair `carriesForeignUid` calls consistent, and the
		// event below would send the worker after whatever now holds the old uid.
		const marked = await this.messageService.transitionPlacement(
			messageId,
			{
				status: MessageStatus.active,
				mailboxId: message.mailboxId,
				uid: message.uid,
				stayingMailboxIds: [message.mailboxId, destinationMailboxId],
			},
			{
				mailboxId: destinationMailboxId,
				status: MessageStatus.moving,
				syncStatus: MessageSyncStatus.pending,
				abandonedMutation: MessageMutation.none,
				originalMailboxId: sourceMailbox.mailboxId,
				originalUid: message.uid,
			},
		);
		if (!marked) {
			this.log.error(
				{ accountId, messageId, destinationMailboxId },
				"Refused: this message's placement changed while the move was being prepared",
			);
			throw new MessagePlacementUnsettledError(
				`Message ${messageId} was not moved: something else changed where it is while this move was being prepared`,
				accountId,
				messageId,
				"in_flight",
			);
		}

		const recordAndSend = async (): Promise<void> => {
			if (message.movedByRemit) {
				await this.messageService.update(messageId, { movedByRemit: false });
			}
			if (thread) await this.relist(thread, destinationMailboxId);
			await this.addressService.reconcileJunkOnlyForMessage(
				messageId,
				configJunkRoles,
			);
			this.log.info(
				{
					messageId,
					from: sourceMailbox.fullPath,
					to: destinationMailbox.fullPath,
				},
				"Moved message (local)",
			);
			await this.enqueueEvent({
				type: "MESSAGE_MOVE",
				schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
				eventId: randomUUID(),
				timestamp: Date.now(),
				accountId,
				messageId,
				sourceMailboxId: mailboxId,
				destinationMailboxId,
				uid: message.uid,
			});
		};
		await recordAndSend().catch(undoThenThrow);
		return moved;
	};

	/**
	 * Move multiple messages to another mailbox. A message that is gone, or that
	 * something else is moving or erasing, stays out of it and the others move. Any
	 * other failure ends the batch. It throws only when no message left its folder
	 * by then: otherwise the caller has to learn which ones left and where each one
	 * came from.
	 *
	 * @param messageIds - Messages to move
	 * @param destinationMailboxId - Destination mailbox ID
	 * @param accountId - Account ID
	 * @param options - Move options (expectedMailboxId)
	 */
	moveMessages = async (
		accountConfigId: string,
		messageIds: string[],
		destinationMailboxId: string,
		accountId: string,
		{ expectedMailboxId }: MoveOptions = {},
	): Promise<MoveMessagesOutcome> => {
		// Every row is settled before the first move is written, so the batch's
		// wait is one row's ceiling rather than the sum across it, and a refusal
		// lands before any part of the batch has committed.
		const sources = await this.settledPlacements(messageIds, accountId);
		const moved: MovedMessage[] = [];
		const delayedMessageIds: string[] = [];
		let fault: unknown;

		for (const source of sources) {
			// A message already in the destination passes, so a request sent again
			// after its answer was lost does not report the mail it moved as refused.
			if (
				expectedMailboxId !== undefined &&
				source.mailboxId !== expectedMailboxId &&
				source.mailboxId !== destinationMailboxId
			) {
				this.log.info(
					{ accountId, messageId: source.messageId },
					"Refused move: this message left the folder the move was decided in",
				);
				continue;
			}
			const accepted = await this.moveSettledMessage(
				accountConfigId,
				source,
				destinationMailboxId,
				accountId,
			).catch((error: unknown) => {
				if (
					error instanceof MessagePlacementUnsettledError ||
					error instanceof MailboxNotSettledError
				) {
					return "NotMoved" as const;
				}
				const left = error instanceof MoveNotUndoneError ? error : undefined;
				if (left) moved.push(left.moved);
				if (left?.state === "Stuck") delayedMessageIds.push(source.messageId);
				if (moved.length === 0) throw error;
				this.log.error(
					{
						accountId,
						messageId: source.messageId,
						moved: moved.length,
						delayedMessageIds,
						error,
					},
					"Move ended early: the messages after this one were not moved",
				);
				if (!left || source !== sources.at(-1)) fault = error;
			});
			if (!accepted) break;
			if (accepted !== "NotMoved") moved.push(accepted);
		}

		return { moved, delayedMessageIds, fault };
	};

	/**
	 * Copy a message to another mailbox.
	 * Creates a new message record locally and enqueues IMAP COPY.
	 *
	 * @param messageId - Message to copy
	 * @param destinationMailboxId - Destination mailbox ID
	 * @param accountId - Account ID
	 * @returns The new message ID for the copy
	 */
	copyMessage = async (
		accountConfigId: string,
		messageId: string,
		destinationMailboxId: string,
		accountId: string,
	): Promise<string> => {
		return this.copySettledMessage(
			accountConfigId,
			await this.settledPlacement(
				await this.messageService.get(messageId),
				accountId,
			),
			destinationMailboxId,
			accountId,
		);
	};

	/**
	 * The copy that is in the folder, or on its way there, so asking twice makes one.
	 * A copy that moved on to another folder keeps its row, and the new one gets the
	 * next id. So does one whose permanent delete waits. Reconciles: when that move or
	 * delete goes back, both are in the folder.
	 */
	private copyIdFor = async (
		messageId: string,
		destinationMailboxId: string,
	): Promise<string> => {
		const copyIds = deriveCopyMessageIds(messageId, destinationMailboxId);
		const copies = (await this.messageService.get(copyIds)).filter(
			({ status }) => status !== MessageStatus.deleted,
		);
		const inFolder = copies.find(
			(copy) =>
				copy.mailboxId === destinationMailboxId && !awaitsOwnErase(copy),
		);
		if (inFolder) return inFolder.messageId;

		const taken = new Set(copies.map((copy) => copy.messageId));
		const free = copyIds.find((id) => !taken.has(id));
		if (free === undefined) {
			throw new ConflictError(
				`Message ${messageId} was not copied: ${copyIds.length} earlier copies made in this folder are now in other folders`,
			);
		}
		return free;
	};

	private copySettledMessage = async (
		accountConfigId: string,
		sourceMessage: MessageItem,
		destinationMailboxId: string,
		accountId: string,
	): Promise<string> => {
		const messageId = sourceMessage.messageId;
		const sourceMailbox = await this.mailboxService.get(
			accountId,
			sourceMessage.mailboxId,
		);
		const destinationMailbox = await this.mailboxService.get(
			accountId,
			destinationMailboxId,
		);
		refuseDeleting([sourceMailbox, destinationMailbox]);

		// Deterministic identity for the copy: derived from the source message and
		// the destination mailbox, so a replayed COPY event or a repeated copy
		// resolves to the same row instead of a fresh unreachable duplicate. A
		// random id (the prior behaviour) left rows no sync or delete could reach
		// (issue #75).
		const newMessageId = await this.copyIdFor(messageId, destinationMailboxId);

		// Upsert, not create: the id is deterministic, so a repeated copy or a
		// retry after a partial failure (row written, event never delivered)
		// re-derives the same id. create throws on the existing row and strands
		// the copy at uid=0 with an undelivered event; upsert no-ops on the row
		// and lets the event be re-enqueued below, keeping the operation
		// idempotent and the copy re-drivable (issue #75).
		const copy = {
			messageId: newMessageId,
			mailboxId: destinationMailboxId,
			uid: 0, // Will be updated by worker after IMAP COPY
			sequenceNumber: 0, // Will be updated by worker
			rfc822Size: sourceMessage.rfc822Size,
			internalDate: sourceMessage.internalDate,
			status: MessageStatus.moving,
			syncStatus: MessageSyncStatus.pending,
			bodyStorageKey: sourceMessage.bodyStorageKey,
			contentHash: sourceMessage.contentHash,
			// The copy inherits the source's stored body, so body-sync's skip guard
			// will never re-derive these. Carry them across or the copy is
			// permanently `uncategorized` while its body says it is fully synced
			// (issue #45).
			category: sourceMessage.category,
			// The record of whether that category was the classifier's answer travels
			// with it (issue #331). Defaulting the copy to `NotExamined` would put a
			// row no classifier will ever reach — its body is already stored — into
			// the cohort a backfill selects as never examined.
			classificationState: sourceMessage.classificationState,
			hasListUnsubscribe: sourceMessage.hasListUnsubscribe,
		};
		let copyRow = await this.messageService.copyMessage(messageId, copy);
		// The row of a copy that was given up. The worker makes no copy for it, so the
		// new request gets a row of its own.
		if (copyRow.item.status === MessageStatus.deleted) {
			await this.messageService.deleteIfPlacement(
				newMessageId,
				{ status: MessageStatus.deleted },
				"MayReturn",
			);
			copyRow = await this.messageService.copyMessage(messageId, copy);
		}

		const waiting = {
			status: MessageStatus.moving,
			mailboxId: destinationMailboxId,
			uid: 0,
		};
		// Another request stored this copy, and takes it back when it is refused
		// below, but only while it is `pending`. `synced` claims the copy from it. Not
		// `failed`: that says a COPY may have been sent, and the worker then gives up
		// on a mail that it can't recognise at the destination.
		const isKept =
			copyRow.created ||
			copyRow.item.status !== MessageStatus.moving ||
			(lacksSource(copyRow.item) &&
				copyRow.item.syncStatus === MessageSyncStatus.failed) ||
			(await this.messageService.transitionPlacement(
				newMessageId,
				{
					...waiting,
					syncStatus: [MessageSyncStatus.pending, MessageSyncStatus.synced],
				},
				{ syncStatus: MessageSyncStatus.synced },
			)) !== undefined;
		// With its row in the list, and only while no other request claimed it.
		const takeBack = () =>
			this.messageService.deleteIfPlacement(
				newMessageId,
				{ ...waiting, syncStatus: MessageSyncStatus.pending },
				"MayReturn",
			);

		// An erase of the source, or a delete of either folder, that was marked by
		// now may not have seen this copy (`sourcesOfWaitingCopies`,
		// `hasMailOnTheWay`), so the copy goes and the caller hears it.
		const [source] = await this.messageService.get([messageId]);
		const folderIds = [sourceMailbox.mailboxId, destinationMailboxId];
		const folders = await this.mailboxService.get(accountId, folderIds);
		const areStaying = folderIds.every((id) =>
			folders.some(
				({ mailboxId, syncStatus }) =>
					mailboxId === id && syncStatus !== MailboxSyncStatus.deleting,
			),
		);
		if (!isKept || source?.status !== MessageStatus.active || !areStaying) {
			if (copyRow.created) await takeBack();
			refuseDeleting(folders);
			this.refusePlacement(sourceMessage, accountId);
		}

		// Copy ThreadMessage entry
		const sourceThreadMessage = await this.threadMessageService.getByMessageId(
			accountConfigId,
			messageId,
		);

		await this.threadMessageService.create({
			accountConfigId: sourceThreadMessage.accountConfigId,
			threadId: sourceThreadMessage.threadId,
			messageId: newMessageId,
			mailboxId: destinationMailboxId,
			uid: 0, // Will be updated by worker
			messageIdHeader: sourceThreadMessage.messageIdHeader,
			inReplyTo: sourceThreadMessage.inReplyTo,
			referenceOrder: sourceThreadMessage.referenceOrder,
			fromEmail: sourceThreadMessage.fromEmail,
			fromName: sourceThreadMessage.fromName,
			subject: sourceThreadMessage.subject,
			internalDate: sourceThreadMessage.internalDate,
			sentDate: sourceThreadMessage.sentDate,
			isRead: sourceThreadMessage.isRead,
			hasAttachment: sourceThreadMessage.hasAttachment,
			star: sourceThreadMessage.star,
			hasStars: sourceThreadMessage.hasStars,
			isDeleted: false,
			snippet: sourceThreadMessage.snippet,
			category: sourceThreadMessage.category,
			// Same reason as `category` above, and the same source row: the copy
			// inherits a stored body, so no classifying pass ever runs over it to
			// derive a `listId` of its own (issue #331).
			listId: sourceThreadMessage.listId,
		});

		this.log.info(
			{
				sourceMessageId: messageId,
				newMessageId,
				from: sourceMailbox.fullPath,
				to: destinationMailbox.fullPath,
			},
			"Created message copy (local)",
		);

		// Before the job is sent, because the job can say it again.
		if (sourceMessage.abandonedMutation === MessageMutation.copy) {
			await this.messageService.transitionPlacement(
				messageId,
				{
					status: MessageStatus.active,
					abandonedMutation: MessageMutation.copy,
				},
				{ abandonedMutation: MessageMutation.none },
			);
		}

		// Enqueue IMAP sync
		const event: MessageCopyEvent = {
			type: "MESSAGE_COPY",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			sourceMessageId: messageId,
			newMessageId,
			sourceMailboxId: sourceMailbox.mailboxId,
			destinationMailboxId,
			uid: sourceMessage.uid,
		};

		await this.enqueueEvent(event).catch((fault: unknown) =>
			handBackThenThrow(fault, async () => {
				if (copyRow.created) await takeBack();
			}),
		);

		return newMessageId;
	};

	/**
	 * Copy multiple messages to another mailbox.
	 *
	 * @param messageIds - Messages to copy
	 * @param destinationMailboxId - Destination mailbox ID
	 * @param accountId - Account ID
	 * @returns Array of new message IDs for the copies
	 */
	copyMessages = async (
		accountConfigId: string,
		messageIds: string[],
		destinationMailboxId: string,
		accountId: string,
	): Promise<string[]> => {
		// Every row is settled before the first copy is written, so the batch's
		// wait is one row's ceiling rather than the sum across it, and a refusal
		// lands before any part of the batch has committed.
		const sources = await Promise.all(
			(await this.messageService.get(messageIds)).map((message) =>
				this.settledPlacement(message, accountId),
			),
		);
		const erased = sources.find(
			({ status }) => status !== MessageStatus.active,
		);
		if (erased) this.refusePlacement(erased, accountId);
		// Only for its refusal. The copy itself asks again, because another request can
		// move an earlier copy on while this batch runs.
		await Promise.all(
			sources.map(({ messageId }) =>
				this.copyIdFor(messageId, destinationMailboxId),
			),
		);

		const newMessageIds: string[] = [];
		for (const source of sources) {
			newMessageIds.push(
				await this.copySettledMessage(
					accountConfigId,
					source,
					destinationMailboxId,
					accountId,
				),
			);
		}
		return newMessageIds;
	};

	/**
	 * Restore a message from Trash to its original mailbox.
	 *
	 * @param messageId - Message to restore
	 * @param accountId - Account ID
	 */
	restoreMessage = async (
		accountConfigId: string,
		messageId: string,
		accountId: string,
	): Promise<void> => {
		const message = await this.messageService.get(messageId);

		if (!message.originalMailboxId) {
			throw new Error("Message has no original mailbox to restore to");
		}

		await this.moveMessage(
			accountConfigId,
			messageId,
			message.originalMailboxId,
			accountId,
			message.mailboxId,
		);
	};

	private readTrash = async (
		accountId: string,
		mailboxId: string,
	): Promise<{ rows: MessageItem[]; erasable: MessageItem[] }> => {
		const rows = await this.messageService.listAllByMailbox(mailboxId);
		const awaited = await sourcesOfWaitingCopies(
			this.messageService,
			accountId,
			rows.map(({ messageId }) => messageId),
		);
		return {
			rows,
			erasable: rows.filter(
				(message) =>
					isErasedByEmptyTrash(message, mailboxId) &&
					!awaited.has(message.messageId),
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
		const { rows, erasable } = await this.readTrash(accountId, mailboxId);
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
		// A message with a permanent delete of its own keeps that delete's mark, and
		// one that a copy still has to be made from stays in Trash.
		const { rows, erasable } = await this.readTrash(
			accountId,
			trashMailbox.mailboxId,
		);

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

	private refusePlacement = (
		message: MessageItem,
		accountId: string,
	): never => {
		this.log.error(
			{ accountId, messageId: message.messageId },
			"Refused: this message's folder and uid do not name the same message",
		);
		throw new MessagePlacementUnsettledError(
			`Message ${message.messageId} was not acted on: its folder and uid do not name the same message`,
			accountId,
			message.messageId,
			"in_flight",
		);
	};

	private settledPlacement = async (
		message: MessageItem,
		accountId: string,
	): Promise<MessageItem> => {
		if (placementBindingOf(message) === "consistent") return message;

		const settled = await waitForPlacementToSettle(
			this.messageService,
			message.messageId,
			{
				timeoutMs: this.moveSettleTimeoutMs,
				pollMs: this.moveSettlePollMs,
			},
		);
		if (placementBindingOf(settled) === "consistent") return settled;
		return this.refusePlacement(settled, accountId);
	};

	/**
	 * Settle a whole batch before any of it is acted on, so one unsettled row
	 * refuses the batch whole rather than leaving part of it expunged, and the
	 * batch's total wait is one row's ceiling rather than the sum across it. A
	 * message that is gone is left out, also when it goes during the wait.
	 */
	private settledPlacements = async (
		messageIds: string[],
		accountId: string,
	): Promise<MessageItem[]> => {
		const settled = await Promise.all(
			(await this.messageService.get(messageIds)).map((message) =>
				this.settledPlacement(message, accountId).catch((error: unknown) => {
					if (isNotFoundError(error)) return undefined;
					throw error;
				}),
			),
		);
		return settled.filter((message) => message !== undefined);
	};

	private relist = async (
		threadMessage: ThreadMessageItem,
		newMailboxId: string,
	): Promise<void> => {
		await this.threadMessageService.update(
			threadMessage.accountConfigId,
			threadMessage.threadMessageId,
			{ mailboxId: newMailboxId, isDeleted: false },
			{
				// Composites contain CURRENT values for condition checking
				// ElectroDB uses these to verify the item state before updating
				composites: {
					mailboxId: threadMessage.mailboxId,
					sentDate: threadMessage.sentDate,
					isRead: threadMessage.isRead,
					isDeleted: threadMessage.isDeleted,
					hasStars: threadMessage.hasStars,
					hasAttachment: threadMessage.hasAttachment,
				},
			},
		);
		this.log.info(
			{
				messageId: threadMessage.messageId,
				threadMessageId: threadMessage.threadMessageId,
				newMailboxId,
			},
			"Updated ThreadMessage for move",
		);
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
	 * Enqueue a message move/delete event, grouped by accountId so events for
	 * different accounts can be processed in parallel.
	 */
	private enqueueEvent = async (
		event: MessageMoveQueueEvent,
	): Promise<void> => {
		await this.queue.send(queueMessage(event));

		this.log.info(
			{ eventId: event.eventId, type: event.type },
			"Enqueued message event",
		);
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

	/**
	 * Undo a mark whose event will not be sent. An undo that worked is the
	 * answer: another request may mark the row right after it, and that is not
	 * this request's change. Only an undo that did not work needs the row read,
	 * which also shows an undo that committed before it failed.
	 *
	 * A row that can't be read counts as not done. A person who hears that a
	 * message left Trash while it is still there loses it to Empty Trash.
	 */
	private handBack = async (
		accountConfigId: string,
		{ messageId, sourceMailboxId, uid, mark, movedByRemit }: MarkedRow,
	): Promise<HandBack> => {
		const logFault = (error: unknown): void => {
			this.log.error(
				{ messageId, error },
				"Undoing a move or delete that failed did not go as it should",
			);
		};
		const undoFaults: unknown[] = [];
		const isRestored = await restoreSourcePlacement(
			{ messageService: this.messageService },
			{
				messageId,
				sourceMailboxId,
				uid,
				syncStatus: MessageSyncStatus.synced,
				abandonedMutation: MessageMutation.none,
				expected: { ...mark, uid },
			},
		).then(
			(outcome) => outcome === "restored",
			(fault: unknown) => {
				undoFaults.push(fault);
				logFault(fault);
				return false;
			},
		);
		if (!isRestored) {
			const read = await this.messageService.get([messageId]).then(
				([row]) => ({ row }),
				(fault: unknown) => ({ fault }),
			);
			if ("fault" in read) {
				logFault(read.fault);
				return { state: "NotDone" };
			}
			const { row } = read;
			const isMarked =
				row?.status === mark.status &&
				row.abandonedMutation === mark.abandonedMutation &&
				row.mailboxId === mark.mailboxId &&
				row.uid === uid;
			if (isMarked && undoFaults.length > 0) {
				return { state: "Stuck", fault: asOneFault(undoFaults) };
			}
			const isDone =
				mark.status === MessageStatus.deleting
					? !row || isMarked
					: row?.mailboxId === mark.mailboxId;
			if (isDone) return { state: "Done" };
			const isBack =
				row?.status === MessageStatus.active &&
				row.mailboxId === sourceMailboxId &&
				row.uid === uid;
			if (!isBack) return { state: "NotDone" };
		}

		const refresh = async (): Promise<void> => {
			if (movedByRemit) {
				await this.messageService.update(messageId, { movedByRemit });
			}
			await this.addressService.reconcileJunkOnlyForMessage(
				messageId,
				await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
					accountConfigId,
				),
			);
		};
		await refresh().catch(logFault);
		return { state: "NotDone" };
	};
}
