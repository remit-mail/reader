import type {
	AccountSettingItem,
	IAccountSettingRepository,
	IMailboxSpecialUseRepository,
	ThreadMessageItem,
} from "@remit/data-ports";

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

export type MessageLinker = (
	row: Pick<ThreadMessageItem, "messageId" | "threadId" | "mailboxId">,
) => string;

/** Links for messages, given the Trash folders of their accounts. */
export const messageLinker =
	(publicOrigin: string, trashMailboxIds: readonly string[]): MessageLinker =>
	(row) =>
		messageLink(
			publicOrigin,
			row,
			trashMailboxIds.find((id) => id === row.mailboxId),
		);

/**
 * The link of one message, or none while it is in no conversation. `settings` are
 * those of the config of `row`, for a caller that asked for them already.
 */
export const linkOfMessage = async (
	client: MessageLinkClient,
	publicOrigin: string,
	accountId: string,
	row: ThreadMessageItem | null,
	settings?: Promise<AccountSettingItem[]>,
): Promise<{ link?: string }> => {
	if (!row) return {};
	const trashMailboxIds = await client.mailboxSpecialUse.findTrashMailboxIds(
		[accountId],
		await (settings ??
			client.accountSetting.listByAccountConfig(row.accountConfigId)),
	);
	return { link: messageLinker(publicOrigin, trashMailboxIds)(row) };
};
