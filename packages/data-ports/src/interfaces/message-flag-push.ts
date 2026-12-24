import type { MessageFlagPushItem, PutMessageFlagPushInput } from "../types.js";

export interface IMessageFlagPushRepository {
	put(input: PutMessageFlagPushInput): Promise<MessageFlagPushItem>;
	find(
		messageId: string,
		flagName: string,
	): Promise<MessageFlagPushItem | null>;
	updateState(
		messageId: string,
		flagName: string,
		state: MessageFlagPushItem["state"],
	): Promise<MessageFlagPushItem>;
	/** Says that a wake-up is on its way, unless a worker has the marker already. */
	markQueued(messageId: string, flagName: string): Promise<void>;
	/** With `operation`, only while the marker still asks for that change. */
	delete(
		messageId: string,
		flagName: string,
		operation?: MessageFlagPushItem["operation"],
	): Promise<void>;
	listByAccountId(accountId: string): Promise<MessageFlagPushItem[]>;
	listByAccountIds(
		accountIds: readonly string[],
	): Promise<MessageFlagPushItem[]>;
	/** The markers without a wake-up on its way. */
	listUnqueuedByAccountId(accountId: string): Promise<MessageFlagPushItem[]>;
}
