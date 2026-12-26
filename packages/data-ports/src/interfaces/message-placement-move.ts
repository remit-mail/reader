import type {
	MessagePlacementMoveItem,
	PutMessagePlacementMoveInput,
} from "../types.js";

export interface IMessagePlacementMoveRepository {
	put(input: PutMessagePlacementMoveInput): Promise<MessagePlacementMoveItem>;
	find(messageId: string): Promise<MessagePlacementMoveItem | null>;
	updateState(
		messageId: string,
		state: MessagePlacementMoveItem["state"],
	): Promise<MessagePlacementMoveItem>;
	/**
	 * Only while the marker is still the one that was read, and `pending`. The push
	 * can have moved it on or dropped it, and another job can have stored a newer
	 * one, whose own push is not on the queue yet.
	 */
	markQueued(marker: MessagePlacementMoveItem): Promise<void>;
	delete(messageId: string): Promise<void>;
	listByAccountId(accountId: string): Promise<MessagePlacementMoveItem[]>;
	listByAccountIds(
		accountIds: readonly string[],
	): Promise<MessagePlacementMoveItem[]>;
}
