import type { MessageFlagPushItem, PutMessageFlagPushInput } from "../types.js";

/** One decision of the person. A later one for the same flag has another `createdAt`. */
export type FlagChange = Pick<
	MessageFlagPushItem,
	"messageId" | "flagName" | "operation" | "createdAt"
>;

export interface IMessageFlagPushRepository {
	put(input: PutMessageFlagPushInput): Promise<MessageFlagPushItem>;
	find(
		messageId: string,
		flagName: string,
	): Promise<MessageFlagPushItem | null>;
	/**
	 * Says that a worker tried the change. `updatedAt` stays at the first try,
	 * because that is when the time to deliver it starts.
	 */
	markTried(change: FlagChange): Promise<void>;
	/** Says that nobody tried the change yet and that no wake-up is on its way. */
	markUntried(change: FlagChange): Promise<void>;
	/**
	 * Says that a wake-up is on its way for a change that nobody tried yet, unless a
	 * worker had the marker since it was read. A tried one stays as it is.
	 */
	markWoken(marker: MessageFlagPushItem): Promise<void>;
	/** Only while the marker still asks for that change. */
	delete(change: FlagChange): Promise<void>;
	listByAccountId(accountId: string): Promise<MessageFlagPushItem[]>;
	listByAccountIds(
		accountIds: readonly string[],
	): Promise<MessageFlagPushItem[]>;
	/**
	 * The markers without a first wake-up on its way. The wake-up of a change made
	 * before `queuedBefore` counts as lost.
	 */
	listUnqueuedByAccountId(
		accountId: string,
		queuedBefore: number,
	): Promise<MessageFlagPushItem[]>;
}
