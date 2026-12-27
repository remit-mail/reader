import { randomUUID } from "node:crypto";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	MailboxNotSettledError,
	MessagePlacementUnsettledError,
} from "@remit/data-ports/errors";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
import {
	MailboxSyncStatus,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { settledFolder } from "./ownership.js";
import { PlacementChange } from "./placement-change.js";

/** Nothing starts into or out of a folder whose delete is recorded. */
/** Nothing starts into or out of a folder whose delete is recorded. */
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

/** Moves messages for a person: first the local rows, then the job for the mail server. */
export class MessageMoveService extends PlacementChange {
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
}
