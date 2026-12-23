import type { ThreadMessageItem } from "@remit/data-ports";
import type { McpDeps } from "./deps.js";
import { readMailContext } from "./mail-context.js";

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
	deps: McpDeps,
	accountConfigId: string,
	messageIds: readonly string[],
): Promise<NamedMessages> => {
	const [{ placeOf }, found] = await Promise.all([
		readMailContext(deps, accountConfigId),
		Promise.all(
			messageIds.map((messageId) =>
				deps.client.threadMessage.findByMessageId(accountConfigId, messageId),
			),
		),
	]);
	const rows = new Map(
		found.flatMap((row) => (row ? [[row.messageId, row] as const] : [])),
	);
	return {
		rowOf: (messageId) => rows.get(messageId),
		refOf: (messageId) => {
			const row = rows.get(messageId);
			return { messageId, ...(row ? { link: placeOf(row).link } : {}) };
		},
	};
};
