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
	/** Only while the marker still asks for that change. */
	delete(change: FlagChange): Promise<void>;
	listByAccountId(accountId: string): Promise<MessageFlagPushItem[]>;
	listByAccountIds(
		accountIds: readonly string[],
	): Promise<MessageFlagPushItem[]>;
}
