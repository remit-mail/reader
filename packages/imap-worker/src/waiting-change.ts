import type { RemitClient } from "@remit/backend/client";
import type { MessageItem } from "@remit/data-ports";
import { MessageMutation } from "@remit/domain-enums";

/**
 * Which change a row that is on its way to another folder waits for, as the value a
 * hand-back writes: `none` is a filing by a filter.
 */
export const waitingChangeOf = async (
	client: Pick<RemitClient, "placementMove">,
	{ messageId, mailboxId }: Pick<MessageItem, "messageId" | "mailboxId">,
	trashMailboxId: string | undefined,
): Promise<MessageItem["abandonedMutation"]> => {
	const marker = await client.placementMove.find(messageId);
	if (marker?.destinationMailboxId === mailboxId) return MessageMutation.none;
	return mailboxId === trashMailboxId
		? MessageMutation.delete
		: MessageMutation.move;
};
