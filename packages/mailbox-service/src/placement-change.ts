import type {
	FifoQueueMessage,
	FifoQueueProducer,
	IAddressRepository,
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	IMessageRepository,
	IThreadMessageRepository,
	MessageItem,
	ThreadMessageItem,
} from "@remit/data-ports";
import {
	isNotFoundError,
	MessagePlacementUnsettledError,
} from "@remit/data-ports/errors";
import type {
	EmptyTrashEvent,
	MessageDeleteEventV3 as MessageDeleteEvent,
	MessageMoveEventV3 as MessageMoveEvent,
} from "@remit/data-ports/mutation-events";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	placementBindingOf,
	waitForPlacementToSettle,
} from "./placement-settled.js";
import { restoreSourcePlacement } from "./restore-source-placement.js";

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

export const asOneFault = (faults: unknown[]): unknown =>
	faults.length === 1
		? faults[0]
		: new AggregateError(faults, "More than one step of this change failed");

export type MessageMoveQueueEvent =
	| MessageDeleteEvent
	| MessageMoveEvent
	| EmptyTrashEvent;

export const queueMessage = (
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

/** What a move and a delete share: the wait for an earlier change, and the way back. */
export class PlacementChange {
	protected messageService: IMessageRepository;
	protected mailboxService: IMailboxRepository;
	protected mailboxSpecialUseService: IMailboxSpecialUseRepository;
	protected threadMessageService: IThreadMessageRepository;
	protected addressService: IAddressRepository;
	protected queue: FifoQueueProducer<MessageMoveQueueEvent>;
	protected log: MessageMoveLogger;
	protected moveSettleTimeoutMs: number;
	protected moveSettlePollMs: number;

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

	protected settledPlacement = async (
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
	protected settledPlacements = async (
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

	protected relist = async (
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
	 * Enqueue a message move/delete event, grouped by accountId so events for
	 * different accounts can be processed in parallel.
	 */
	protected enqueueEvent = async (
		event: MessageMoveQueueEvent,
	): Promise<void> => {
		await this.queue.send(queueMessage(event));

		this.log.info(
			{ eventId: event.eventId, type: event.type },
			"Enqueued message event",
		);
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
	protected handBack = async (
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
