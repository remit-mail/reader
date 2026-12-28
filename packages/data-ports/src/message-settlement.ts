import { MessageMutation } from "@remit/domain-enums";
import type { MessageItem } from "./types.js";

export type MessageSettlementFields = Pick<MessageItem, "abandonedMutation">;

/**
 * Which change of a mail was not made, and `none` where none failed. The app asks
 * this, until it reads the field itself.
 */
export const abandonedMutationOf = (
	message: MessageSettlementFields,
): MessageItem["abandonedMutation"] => message.abandonedMutation;

export const hasAbandonedDelete = (message: MessageSettlementFields): boolean =>
	message.abandonedMutation === MessageMutation.delete;

export const hasAbandonedMove = (message: MessageSettlementFields): boolean =>
	message.abandonedMutation === MessageMutation.move;
