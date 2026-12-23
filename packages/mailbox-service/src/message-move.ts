import { randomUUID } from "node:crypto";
import {
	type FifoQueueMessage,
	type FifoQueueProducer,
	type IAddressRepository,
	type IMailboxRepository,
	type IMailboxSpecialUseRepository,
	type IMessageRepository,
	type IThreadMessageRepository,
	type MessageItem,
	QUEUE_BATCH_LIMIT,
} from "@remit/data-ports";
import {
	FolderRoleUnresolvedError,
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
import { deriveCopyMessageId } from "@remit/data-ports/id";
import {
	type EmptyTrashEventV3 as EmptyTrashEvent,
	type MessageCopyEventV3 as MessageCopyEvent,
	type MessageDeleteEventV3 as MessageDeleteEvent,
	type MessageMoveEventV3 as MessageMoveEvent,
	PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
} from "@remit/data-ports/mutation-events";
import {
	CanonicalMailboxRole,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	awaitsOwnErase,
	placementBindingOf,
	uidMailboxIdOf,
	waitForPlacementToSettle,
} from "./placement-settled.js";
import { restoreSourcePlacement } from "./restore-source-placement.js";

/**
 * What a delete batch left alone: a row whose placement changed between the
 * read that decided this delete and the mark that recorded it, which belongs to
 * whoever changed it (docs/architecture/imap-mutations.md R3), a row already in
 * Trash that the caller did not ask to erase, and a row whose event the queue
 * refused while it took others of the batch. Named because the
 * client removed it optimistically, and a row that reappears unexplained is a
 * failure the user cannot act on.
 */
export interface DeleteMessagesOutcome {
	refusedMessageIds: string[];
	/** The messages moved to Trash. Empty for a permanent delete. */
	trashed: MovedMessage[];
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

/** An event, and the undo of the local write it was enqueued for. */
interface UndoableEvent<T> {
	event: T;
	handBack: () => Promise<void>;
}

type BatchEnqueueOutcome =
	| { outcome: "sent" }
	| {
			outcome: "unsent";
			unsent: UndoableEvent<MessageDeleteEvent>[];
			fault: unknown;
	  };

/** Undo every write whose event never left, then fail with the queue's error. */
const handBackThenThrow = async (
	fault: unknown,
	handBacks: ReadonlyArray<() => Promise<void>>,
): Promise<never> => {
	const undoFaults: unknown[] = [];
	for (const handBack of handBacks) {
		await handBack().catch((undoFault: unknown) => {
			undoFaults.push(undoFault);
		});
	}
	if (undoFaults.length > 0) {
		throw new AggregateError(
			[fault, ...undoFaults],
			"The queue refused the event, and handing the local write back failed too",
		);
	}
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
}

export interface MoveOptions {
	/** The folder the caller decided the move in. A message that has left it is refused. */
	expectedMailboxId?: string;
}

export interface MoveMessagesOutcome {
	/**
	 * The messages that were already in the destination or were moved there
	 * locally. The worker still has to move the latter on the mail server.
	 */
	moved: MovedMessage[];
}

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
	 * @param options - Delete options (permanent, expectedMailboxId)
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
	 * @param options - Delete options (permanent, expectedMailboxId)
	 */
	deleteMessages = async (
		accountConfigId: string,
		messageIds: string[],
		accountId: string,
		options: DeleteOptions = {},
	): Promise<DeleteMessagesOutcome> => {
		if (messageIds.length === 0) return { refusedMessageIds: [], trashed: [] };

		// Batch get all messages
		const rows = await this.messageService.get(messageIds);
		if (rows.length === 0) return { refusedMessageIds: [], trashed: [] };

		// Ahead of the Trash gates below, which compare `mailboxId` against the
		// Trash folder: an in-flight move makes that comparison answer for a
		// folder the message has not reached.
		const messages = await this.settledPlacements(rows, accountId);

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

			if (
				options.expectedMailboxId !== undefined &&
				message.mailboxId !== options.expectedMailboxId
			) {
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

		// Collect all events for batch SQS send
		const events: UndoableEvent<MessageDeleteEvent>[] = [];

		// Process move to trash
		if (trashMailbox && moveToTrashMessages.length > 0) {
			// Every message in the batch shares the config, so its Junk and Trash
			// folders resolve once rather than once per message.
			const configJunkRoles =
				await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
					accountConfigId,
				);
			for (const { messageId, message, sourceMailbox } of moveToTrashMessages) {
				// The optimistic write is a transition off the row this call read
				// (imap-mutations R3). Several folder lookups stand between the read
				// and here, and PLACEMENT_MOVE_PUSH runs on a queue this account's
				// FIFO group does not order, so the row can settle onto a different
				// folder and uid in between. Writing anyway would stamp `moving` and
				// the OLD uid over the new placement, and the event enqueued below
				// would name a uid the source no longer holds — a delete aimed at
				// whatever message has since taken that number.
				const marked = await this.messageService.transitionPlacement(
					messageId,
					{
						// `active`, not whatever the row was read as: a row already
						// `moving` or `deleting` is mid-mutation, and marking it again
						// would enqueue a second event against the same uid.
						status: MessageStatus.active,
						mailboxId: message.mailboxId,
						uid: message.uid,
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
				if (!marked) {
					refused.push(messageId);
					this.log.info(
						{ accountId, messageId },
						"Refused delete: this message's placement changed after it was read",
					);
					continue;
				}

				// Update ThreadMessage
				const threadId = await this.updateThreadMessageForMove(
					accountConfigId,
					messageId,
					trashMailbox.mailboxId,
				);

				await this.addressService.reconcileJunkOnlyForMessage(
					messageId,
					configJunkRoles,
				);
				trashed.push({
					messageId,
					mailboxId: sourceMailbox.mailboxId,
					threadId,
					trashMailboxId: trashMailbox.mailboxId,
				});

				events.push({
					event: {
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
					},
					handBack: () =>
						this.handBackUnsentMutation(
							accountConfigId,
							messageId,
							sourceMailbox.mailboxId,
							message.uid,
						),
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
			// A transition off the row this call read, like the trash path above
			// (imap-mutations R3). The expunge below is aimed at a specific uid in
			// a specific folder, so a row that has moved since the read must not be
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
			if (!marked) {
				refused.push(messageId);
				this.log.info(
					{ accountId, messageId },
					"Refused permanent delete: this message's placement changed after it was read",
				);
				continue;
			}

			// Hidden here and removed by the worker once the mail is erased, so no
			// list shows a message that is on its way out (issue #212). The rows
			// stay because the erase can still find that the mail has left: they
			// are what shows it again, and what the cursor rebuild finds it by.
			await this.hideThreadMessages(accountConfigId, messageId);

			events.push({
				event: {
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
				},
				handBack: () =>
					this.handBackUnsentMutation(
						accountConfigId,
						messageId,
						sourceMailbox.mailboxId,
						message.uid,
					),
			});
		}

		if (permanentDeleteMessages.length > 0) {
			this.log.info(
				{ count: permanentDeleteMessages.length },
				"Marked messages for permanent deletion (local)",
			);
		}

		const unsent = await this.enqueueEventsBatch(events);

		return {
			refusedMessageIds: [...refused, ...unsent],
			trashed: trashed.filter(({ messageId }) => !unsent.includes(messageId)),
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

		// The optimistic write is a transition off the row this call read
		// (imap-mutations R3). Three mailbox lookups stand between the read and
		// here, and PLACEMENT_MOVE_PUSH runs on a queue this account's FIFO group
		// does not order, so the row can settle onto a different folder and uid in
		// between. A blind write would stamp `moving` and the OLD uid over that
		// placement, leaving a pair `carriesForeignUid` calls consistent, and the
		// event below would send the worker after whatever now holds the old uid.
		const moved = await this.messageService.transitionPlacement(
			messageId,
			{
				status: MessageStatus.active,
				mailboxId: message.mailboxId,
				uid: message.uid,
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
		if (!moved) {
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

		if (message.movedByRemit) {
			await this.messageService.update(messageId, { movedByRemit: false });
		}

		// Update ThreadMessage
		const threadId = await this.updateThreadMessageForMove(
			accountConfigId,
			messageId,
			destinationMailboxId,
		);

		const configJunkRoles =
			await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
				accountConfigId,
			);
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

		// Enqueue IMAP sync
		const event: MessageMoveEvent = {
			type: "MESSAGE_MOVE",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			messageId,
			sourceMailboxId: sourceMailbox.mailboxId,
			destinationMailboxId,
			uid: message.uid,
		};

		await this.enqueueEvent(event, () =>
			this.handBackUnsentMutation(
				accountConfigId,
				messageId,
				sourceMailbox.mailboxId,
				message.uid,
			),
		);
		return {
			messageId,
			mailboxId,
			threadId,
			trashMailboxId: configJunkRoles.trashMailboxIds.find(
				(id) => id === destinationMailboxId,
			),
		};
	};

	/**
	 * Move multiple messages to another mailbox. A failure after the first
	 * accepted move ends the batch and does not throw: the caller has to learn
	 * which messages are on their way and where each one came from.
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
		const sources = await this.settledPlacements(
			await this.messageService.get(messageIds),
			accountId,
		);
		const moved: MovedMessage[] = [];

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
				if (moved.length === 0) throw error;
				this.log.error(
					{
						accountId,
						messageId: source.messageId,
						moved: moved.length,
						error,
					},
					"Move ended early: the messages from this one on were not moved",
				);
			});
			if (!accepted) break;
			moved.push(accepted);
		}

		return { moved };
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

		// Deterministic identity for the copy: derived from the source message and
		// the destination mailbox, so a replayed COPY event or a repeated copy
		// resolves to the same row instead of a fresh unreachable duplicate. A
		// random id (the prior behaviour) left rows no sync or delete could reach
		// (issue #75).
		const newMessageId = deriveCopyMessageId(messageId, destinationMailboxId);

		// Upsert, not create: the id is deterministic, so a repeated copy or a
		// retry after a partial failure (row written, event never delivered)
		// re-derives the same id. create throws on the existing row and strands
		// the copy at uid=0 with an undelivered event; upsert no-ops on the row
		// and lets the event be re-enqueued below, keeping the operation
		// idempotent and the copy re-drivable (issue #75).
		const copyRow = await this.messageService.copyMessage(messageId, {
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
		});

		// Copy ThreadMessage entry
		const sourceThreadMessage = await this.threadMessageService.getByMessageId(
			accountConfigId,
			messageId,
		);

		const copyListing = await this.threadMessageService.create({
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

		await this.enqueueEvent(event, async () => {
			await this.threadMessageService.deleteMany([
				{
					accountConfigId: copyListing.accountConfigId,
					threadMessageId: copyListing.threadMessageId,
				},
			]);
			if (!copyRow.created) return;
			await this.messageService.deleteIfPlacement(newMessageId, {
				status: MessageStatus.moving,
				mailboxId: destinationMailboxId,
				uid: 0,
			});
		});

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
		const sources = await this.settledPlacements(
			await this.messageService.get(messageIds),
			accountId,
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
	 */
	emptyTrash = async (
		accountConfigId: string,
		accountId: string,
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

		const rows = await this.messageService.listAllByMailbox(
			trashMailbox.mailboxId,
		);

		// Reconciles, never waits (imap-mutations R2). A row whose move into
		// Trash has not settled names this folder while still carrying the SOURCE
		// folder's uid, and marking it `deleting` overwrites the only marker that
		// says so: its own MESSAGE_MOVE then reads the row as settled and returns
		// without moving anything, and the worker's expunge binds that borrowed
		// uid against whatever Trash really holds at it. Left as it stands, that
		// move settles the row on its own, so the message is in Trash by the time
		// the sweep reaches it and goes with the rest of this same press — only
		// the count below is one short of what the sweep ends up removing.
		//
		// `uidMailboxIdOf`, the same question the sweep asks (#1217).
		// The binding form reads `status` too, and `status` is exactly what this
		// mark is about to overwrite, so the two halves of one gate would have
		// disagreed the moment the mark landed.
		//
		// A message with a permanent delete of its own keeps that delete's mark.
		const candidates = rows.filter(
			(message) =>
				uidMailboxIdOf(message) === trashMailbox.mailboxId &&
				!awaitsOwnErase(message),
		);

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
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			eventId: randomUUID(),
			timestamp: Date.now(),
			accountId,
			trashMailboxId: trashMailbox.mailboxId,
			trashUidValidity,
		};

		await this.enqueueEvent(event, async () => {
			for (const restore of undo) await restore();
		});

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
	 * batch's total wait is one row's ceiling rather than the sum across it.
	 */
	private settledPlacements = async (
		messages: MessageItem[],
		accountId: string,
	): Promise<MessageItem[]> =>
		Promise.all(
			messages.map((message) => this.settledPlacement(message, accountId)),
		);

	private updateThreadMessageForMove = async (
		accountConfigId: string,
		messageId: string,
		newMailboxId: string,
	): Promise<string> => {
		const threadMessage = await this.threadMessageService.getByMessageId(
			accountConfigId,
			messageId,
		);

		this.log.info(
			{
				messageId,
				accountConfigId: threadMessage.accountConfigId,
				threadMessageId: threadMessage.threadMessageId,
				sentDate: threadMessage.sentDate,
				newMailboxId,
			},
			"Updating ThreadMessage for move",
		);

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
				messageId,
				threadMessageId: threadMessage.threadMessageId,
				newMailboxId,
			},
			"Updated ThreadMessage for move",
		);
		return threadMessage.threadId;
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
		handBack: () => Promise<void>,
	): Promise<void> => {
		await this.queue
			.send(queueMessage(event))
			.catch((fault: unknown) => handBackThenThrow(fault, [handBack]));

		this.log.info(
			{ eventId: event.eventId, type: event.type },
			"Enqueued message event",
		);
	};

	/**
	 * Enqueue multiple events in batches of at most {@link QUEUE_BATCH_LIMIT}.
	 * Answers the messages the queue did not take, after handing them back.
	 * Throws only when it took none, because the others are deleted already.
	 */
	private enqueueEventsBatch = async (
		events: UndoableEvent<MessageDeleteEvent>[],
	): Promise<string[]> => {
		const enqueued = await this.sendEventsBatch(events);
		if (enqueued.outcome === "sent") return [];
		const { fault, unsent } = enqueued;
		await handBackThenThrow(
			fault,
			unsent.map(({ handBack }) => handBack),
		).catch((error: unknown) => {
			if (unsent.length === events.length) throw error;
			this.log.error(
				{ unsent: unsent.length, events: events.length, error },
				"Delete accepted in part: the queue did not take the rest",
			);
		});
		return unsent.map(({ event }) => event.messageId);
	};

	// A batch send can succeed while refusing some of its entries.
	private sendEventsBatch = async (
		events: UndoableEvent<MessageDeleteEvent>[],
	): Promise<BatchEnqueueOutcome> => {
		for (let i = 0; i < events.length; i += QUEUE_BATCH_LIMIT) {
			const batch = events.slice(i, i + QUEUE_BATCH_LIMIT);
			const sent = await this.queue
				.sendBatch(batch.map(({ event }) => queueMessage(event)))
				.then(
					(result) => ({ refused: result.refused }),
					(fault: unknown) => ({ fault }),
				);
			if ("fault" in sent) {
				return {
					outcome: "unsent",
					unsent: events.slice(i),
					fault: sent.fault,
				};
			}
			if (sent.refused.size > 0) {
				const refused = batch.filter((_, idx) => sent.refused.has(idx));
				return {
					outcome: "unsent",
					unsent: [...refused, ...events.slice(i + QUEUE_BATCH_LIMIT)],
					fault: new Error(
						`The queue refused ${refused.length} of ${events.length} delete event(s)`,
					),
				};
			}
		}

		if (events.length > 0) {
			this.log.info({ count: events.length }, "Enqueued message events batch");
		}
		return { outcome: "sent" };
	};

	private handBackUnsentMutation = async (
		accountConfigId: string,
		messageId: string,
		sourceMailboxId: string,
		uid: number,
	): Promise<void> => {
		await restoreSourcePlacement(
			{ messageService: this.messageService },
			{
				messageId,
				sourceMailboxId,
				uid,
				syncStatus: MessageSyncStatus.synced,
				abandonedMutation: MessageMutation.none,
			},
		);
		await this.addressService.reconcileJunkOnlyForMessage(
			messageId,
			await this.mailboxSpecialUseService.resolveJunkRolesForConfig(
				accountConfigId,
			),
		);
	};
}
