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
	/** Only from `pending`: the push can have moved the marker on, or dropped it. */
	markQueued(messageId: string): Promise<void>;
	delete(messageId: string): Promise<void>;
	listByAccountId(accountId: string): Promise<MessagePlacementMoveItem[]>;
	listByAccountIds(
		accountIds: readonly string[],
	): Promise<MessagePlacementMoveItem[]>;
}
