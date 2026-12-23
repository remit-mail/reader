import type {
	IMailboxSpecialUseRepository,
	ThreadMessageItem,
} from "@remit/data-ports";

export interface MessageLinkClient {
	mailboxSpecialUse: Pick<
		IMailboxSpecialUseRepository,
		"resolveJunkRolesForConfig"
	>;
}

export type MessageLinker = (
	row: Pick<ThreadMessageItem, "messageId" | "threadId" | "mailboxId">,
) => string;

/**
 * The address that opens a message in the app. Its first segment is only the
 * list shown beside the message, so the address keeps working after a move. A
 * message in Trash opens in that list, where deleting it means erasing it.
 */
export const messageLinker = async (
	client: MessageLinkClient,
	publicOrigin: string,
	accountConfigId: string,
): Promise<MessageLinker> => {
	const { trashMailboxIds } =
		await client.mailboxSpecialUse.resolveJunkRolesForConfig(accountConfigId);
	return ({ messageId, threadId, mailboxId }) => {
		const list = trashMailboxIds.includes(mailboxId) ? mailboxId : "inbox";
		return new URL(`/mail/${list}/${threadId}/${messageId}`, publicOrigin).href;
	};
};
