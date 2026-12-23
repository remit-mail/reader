import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	BulkMessageInputSchema,
	TestConnectionInputSchema,
} from "@remit/api-zod-schemas";
import { MessageStatus } from "@remit/domain-enums";
import {
	accept,
	invalid,
	ownedAccount,
	ownedMessagesByAccount,
	requireTrashMailbox,
} from "@remit/mailbox-service";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { plural } from "./folder-tools.js";
import { readMessageRefs } from "./message-refs.js";
import {
	asJson,
	notFoundRefusal,
	refused,
	unsettledRefusal,
} from "./tool-result.js";

const ERASE = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: false,
} as const;

const notFound = notFoundRefusal("");

const confirmationInput = z
	.string()
	.min(1)
	.optional()
	.describe(
		"The confirmation from the first call. Send it only after the user agreed to the question that came with it.",
	);

/**
 * Stands for exactly these messages, so that a yes about three messages never
 * erases three others.
 */
const confirmationOf = (messageIds: readonly string[]): string => {
	const hash = createHash("sha256").update([...messageIds].sort().join(" "));
	return `${messageIds.length}-${hash.digest("hex").slice(0, 16)}`;
};

const ask = (
	title: string,
	place: string,
	messageIds: readonly string[],
	staleConfirmation: string | undefined,
) => ({
	erased: 0,
	question: `${title} ${plural(messageIds.length, "message", "messages")} in ${place} ${messageIds.length === 1 ? "is" : "are"} erased from the mail server and cannot be restored.`,
	confirmation: confirmationOf(messageIds),
	message: `${staleConfirmation ? "The confirmation was for other messages than the ones there now, so nothing was erased." : "Nothing is erased yet."} Put the question to the user. Only when they agree, call this tool again with the same arguments and this confirmation.`,
});

const ERASING =
	"They are gone from the lists. The mail server erases them shortly; a message it can't erase comes back in Trash.";

export const registerEraseTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	const { client } = deps;

	const placeOf = async (
		accountId: string,
		trashMailboxId: string,
	): Promise<string> => {
		const [{ email }, { fullPath }] = await Promise.all([
			client.account.get(accountId),
			client.mailbox.get(accountId, trashMailboxId),
		]);
		return `“${fullPath}” of ${email}`;
	};

	server.registerTool(
		"empty_trash",
		{
			description:
				"Erase every message in an account's Trash folder for good, in two calls. The first call erases nothing: it answers with a question that names the number of messages, and a confirmation. Put that question to the user, and call again with the confirmation only when they agree. Erases exactly the messages the question was about; when Trash holds other messages by then, it asks again. `stillArriving` counts messages still on their way into Trash, which are not included.",
			annotations: ERASE,
			inputSchema: {
				accountId: TestConnectionInputSchema.shape.accountId.unwrap(),
				confirmation: confirmationInput,
			},
		},
		async ({ accountId, confirmation }) => {
			const owned = await client.account
				.get(accountId)
				.then((account) => ownedAccount(account, accountConfigId, "act"))
				.catch(notFound);
			if (!owned.ok) return refused(owned.refusal);
			const { trashMailboxId, messageIds, arrivingCount } =
				await client.messageMove.trashContents(accountId);
			const place = await placeOf(accountId, trashMailboxId);
			const arriving =
				arrivingCount > 0 ? { stillArriving: arrivingCount } : {};
			if (messageIds.length === 0) {
				return asJson({
					erased: 0,
					message: `There is nothing to erase in ${place}.`,
					...arriving,
				});
			}
			if (confirmation !== confirmationOf(messageIds)) {
				return asJson({
					...ask("Empty Trash?", place, messageIds, confirmation),
					...arriving,
				});
			}
			const { deletedCount } = await client.messageMove.emptyTrash(
				accountConfigId,
				accountId,
				messageIds,
			);
			return asJson({ erased: deletedCount, message: ERASING, ...arriving });
		},
	);

	server.registerTool(
		"erase_messages",
		{
			description:
				"Erase chosen messages that are in Trash for good, in two calls. The first call erases nothing: it answers with a question that names the number of messages, and a confirmation. Put that question to the user, and call again with the same messageIds and the confirmation only when they agree. Takes messages of one account per call. `leftAlone` names messages that are not in Trash, no longer exist, or are being erased already; use trash_messages to move mail to Trash first.",
			annotations: ERASE,
			inputSchema: {
				...BulkMessageInputSchema.shape,
				confirmation: confirmationInput,
			},
		},
		async ({ messageIds, confirmation }) => {
			const ids = [...new Set(messageIds)];
			const owned = await ownedMessagesByAccount(
				client,
				ids,
				accountConfigId,
				"act",
			)
				.then((byAccount) =>
					byAccount.ok && byAccount.value.size > 1
						? invalid("All messages must belong to the same account")
						: byAccount,
				)
				.catch(notFound);
			if (!owned.ok) return refused(owned.refusal);
			const [accountId] = owned.value.keys();
			if (accountId === undefined) {
				return asJson({
					erased: 0,
					message: "These messages no longer exist.",
					leftAlone: ids,
				});
			}
			const { mailboxId: trashMailboxId } = requireTrashMailbox(
				await client.mailboxSpecialUse.resolveTrashRole(accountId),
				"confirmed",
				accountId,
			);
			const inTrash = (await client.message.get(ids))
				.filter(
					({ mailboxId, status }) =>
						mailboxId === trashMailboxId && status !== MessageStatus.deleting,
				)
				.map(({ messageId }) => messageId);
			const place = await placeOf(accountId, trashMailboxId);
			const without = (erased: readonly string[]) => {
				const leftAlone = ids.filter((id) => !erased.includes(id));
				return leftAlone.length > 0 ? { leftAlone } : {};
			};
			if (inTrash.length === 0) {
				return asJson({
					erased: 0,
					message: `None of these messages can be erased from ${place}.`,
					...without([]),
				});
			}
			const { refOf, rowOf } = await readMessageRefs(
				deps,
				accountConfigId,
				inTrash,
			);
			if (confirmation !== confirmationOf(inTrash)) {
				return asJson({
					...ask("Permanently delete?", place, inTrash, confirmation),
					messages: inTrash.map((id) => ({
						...refOf(id),
						subject: rowOf(id)?.subject,
					})),
					...without(inTrash),
				});
			}
			const outcome = await client.messageMove
				.deleteMessages(accountConfigId, inTrash, accountId, {
					permanent: true,
					expectedMailboxId: trashMailboxId,
				})
				.then(accept)
				.catch(unsettledRefusal);
			if (!outcome.ok) return refused(outcome.refusal);
			const { refusedMessageIds, delayedMessageIds } = outcome.value;
			const erased = inTrash.filter((id) => !refusedMessageIds.includes(id));
			return asJson({
				erased: erased.length,
				message: ERASING,
				messages: erased.map(refOf),
				...without(erased),
				...(delayedMessageIds.length > 0 ? { delayed: delayedMessageIds } : {}),
			});
		},
	);
};
