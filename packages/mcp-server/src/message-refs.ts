import { messageLinker } from "@remit/backend/message-link";
import type { ThreadMessageItem } from "@remit/data-ports";
import type { McpDeps } from "./deps.js";

/** How an answer names a message: its id, and the link that opens it in the app. */
export interface MessageRef {
	messageId: string;
	/** Absent for a message in no conversation, which has no address in the app. */
	link?: string;
}

export interface NamedMessages {
	refOf: (messageId: string) => MessageRef;
	rowOf: (messageId: string) => ThreadMessageItem | undefined;
}

/** Read before a change, so that a failure here can't hide what the change did. */
export const readMessageRefs = async (
	{ client, apiConfig }: McpDeps,
	accountConfigId: string,
	messageIds: readonly string[],
): Promise<NamedMessages> => {
	const [accounts, settings, found] = await Promise.all([
		client.account.listAllByAccountConfig(accountConfigId),
		client.accountSetting.listByAccountConfig(accountConfigId),
		Promise.all(
			messageIds.map((messageId) =>
				client.threadMessage.findByMessageId(accountConfigId, messageId),
			),
		),
	]);
	const linkTo = await messageLinker(
		client,
		apiConfig.publicOrigin,
		accounts.map(({ accountId }) => accountId),
		settings,
	);
	const rows = new Map(
		found.flatMap((row) => (row ? [[row.messageId, row] as const] : [])),
	);
	return {
		rowOf: (messageId) => rows.get(messageId),
		refOf: (messageId) => {
			const row = rows.get(messageId);
			return { messageId, ...(row ? { link: linkTo(row) } : {}) };
		},
	};
};
