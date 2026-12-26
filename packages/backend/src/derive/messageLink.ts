import type {
	AccountSettingItem,
	IAccountSettingRepository,
	IMailboxSpecialUseRepository,
	ThreadMessageItem,
} from "@remit/data-ports";
import type { MovedMessage } from "@remit/mailbox-service";

export interface MessageLinkClient {
	mailboxSpecialUse: Pick<IMailboxSpecialUseRepository, "findTrashMailboxIds">;
	accountSetting: Pick<IAccountSettingRepository, "listByAccountConfig">;
}

/**
 * The address that opens a message in the app. Its first segment is only the
 * list shown beside the message, so the address keeps working after a move. A
 * message in Trash opens in that list, where deleting it means erasing it.
 */
export const messageLink = (
	publicOrigin: string,
	{ messageId, threadId }: Pick<ThreadMessageItem, "messageId" | "threadId">,
	trashMailboxId?: string,
): string =>
	new URL(
		`/mail/${trashMailboxId ?? "inbox"}/${threadId}/${messageId}`,
		publicOrigin,
	).href;

/** The address that opens a mail of the outbox in the app, whatever its status. */
export const outboxLink = (
	publicOrigin: string,
	outboxMessageId: string,
): string =>
	new URL(`/mail/outbox/draft/${outboxMessageId}`, publicOrigin).href;

/** The link of a message that just moved, or none while it is in no conversation. */
export const linkOfMoved = (
	publicOrigin: string,
	{ messageId, threadId, trashMailboxId }: MovedMessage,
): { link?: string } =>
	threadId
		? {
				link: messageLink(
					publicOrigin,
					{ messageId, threadId },
					trashMailboxId,
				),
			}
		: {};

export type MessageLinker = (
	row: Pick<ThreadMessageItem, "messageId" | "threadId" | "mailboxId">,
) => string;

/** Links for messages of these accounts, wherever each one is now. */
export const messageLinker = async (
	client: Pick<MessageLinkClient, "mailboxSpecialUse">,
	publicOrigin: string,
	accountIds: readonly string[],
	settings: readonly AccountSettingItem[],
): Promise<MessageLinker> => {
	const trashMailboxIds = await client.mailboxSpecialUse.findTrashMailboxIds(
		accountIds,
		settings,
	);
	return (row) =>
		messageLink(
			publicOrigin,
			row,
			trashMailboxIds.find((id) => id === row.mailboxId),
		);
};

/** The link of one message, or none while it is in no conversation. */
export const linkOfMessage = async (
	client: MessageLinkClient,
	publicOrigin: string,
	accountId: string,
	row: ThreadMessageItem | null,
): Promise<{ link?: string }> => {
	if (!row) return {};
	const linkTo = await messageLinker(
		client,
		publicOrigin,
		[accountId],
		await client.accountSetting.listByAccountConfig(row.accountConfigId),
	);
	return { link: linkTo(row) };
};
