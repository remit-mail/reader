import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	BulkMessageInputSchema,
	TestConnectionInputSchema,
} from "@remit/api-zod-schemas";
import {
	assertMailKeepsWorking,
	deleteAccountFor,
	disconnectSignInFor,
} from "@remit/backend/account-operations";
import { listOpenChangesFor } from "@remit/backend/open-changes";
import { MessageStatus } from "@remit/domain-enums";
import {
	accept,
	confirmationOf,
	invalid,
	ownedAccount,
	ownedMessagesByAccount,
	requireTrashMailbox,
	TrashChangedError,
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

const NEXT =
	"Put the question to the user. Only when they agree, call this tool again with the same arguments and this confirmation.";

const ask = (
	title: string,
	place: string,
	messageCount: number,
	confirmation: string,
	staleConfirmation: string | undefined,
) => ({
	erased: 0,
	question: `${title} ${plural(messageCount, "message", "messages")} in ${place} ${messageCount === 1 ? "is" : "are"} erased from the mail server and cannot be restored.`,
	confirmation,
	message: `${staleConfirmation ? "The confirmation was for other messages than the ones there now, so nothing was erased." : "Nothing is erased yet."} ${NEXT}`,
});

/** The question before a removal, with each open calendar change that goes with it. */
const askToRemove = (
	{ title, stays }: { title: string; stays: string },
	changes: readonly { summary: string; start: string }[],
	confirmation: string,
	staleConfirmation: string | undefined,
) => {
	const isLosing = changes.length > 0;
	const lost = `${plural(changes.length, "calendar change", "calendar changes")} of it may not have reached the provider, and cannot be restored.`;
	const stale = isLosing
		? "The confirmation was for other calendar changes than the ones open now, so nothing was removed."
		: "The confirmation doesn't belong to this question, so nothing was removed.";
	return {
		question: [title, ...(isLosing ? [lost] : []), stays].join(" "),
		...(isLosing && {
			calendarChanges: changes.map(({ summary, start }) => ({
				title: summary,
				start,
			})),
		}),
		confirmation,
		message: [
			staleConfirmation ? stale : "Nothing is removed yet.",
			...(isLosing
				? [
						"Show the user the title and start of each of the calendarChanges with the question.",
					]
				: []),
			NEXT,
		].join(" "),
	};
};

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
			const emptied =
				confirmation === undefined
					? undefined
					: await client.messageMove
							.emptyTrash(accountConfigId, accountId, confirmation)
							.catch((error: unknown) => {
								if (error instanceof TrashChangedError) return undefined;
								throw error;
							});
			const contents = await client.messageMove.trashContents(accountId);
			const arriving =
				contents.arrivingCount > 0
					? { stillArriving: contents.arrivingCount }
					: {};
			if (emptied) {
				return asJson({
					erased: emptied.deletedCount,
					message: ERASING,
					...arriving,
				});
			}
			const place = await placeOf(accountId, contents.trashMailboxId);
			if (contents.messageCount === 0) {
				return asJson({
					erased: 0,
					message: `There is nothing to erase in ${place}.`,
					...arriving,
				});
			}
			return asJson({
				...ask(
					"Empty Trash?",
					place,
					contents.messageCount,
					contents.confirmation,
					confirmation,
				),
				...arriving,
			});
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
			const expected = confirmationOf(inTrash);
			if (confirmation !== expected) {
				return asJson({
					...ask(
						"Permanently delete?",
						place,
						inTrash.length,
						expected,
						confirmation,
					),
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

export const registerAccountEraseTools = (
	server: McpServer,
	{ client }: McpDeps,
	accountConfigId: string,
	mayReadCalendars: boolean,
): void => {
	/** The open changes that go with an account, unless this sign-in may not show them. */
	const readOpenChanges = async (accountId: string) => {
		const open = await listOpenChangesFor(client, accountConfigId, accountId);
		return open.items.length > 0 && !mayReadCalendars
			? invalid(
					"Nothing was removed. This account has calendar changes that may not have reached the provider, and the user has to see them first. This sign-in lacks the permission calendar, which it takes to show them.",
				)
			: accept(open);
	};

	server.registerTool(
		"delete_account",
		{
			description:
				"Remove an email account from remit, in two calls. Its drafts, the mail that waits to be sent and the calendar changes that have not reached the provider are erased for good; the mail and the calendars at the provider stay. The first call removes nothing: it answers with a question that names the account, the title and start of each of those changes in `calendarChanges`, and a confirmation. Put that question to the user with those changes, and call again with the confirmation only when they agree.",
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
			const { email } = owned.value;
			const open = await readOpenChanges(accountId);
			if (!open.ok) return refused(open.refusal);
			const { items, confirmation: seen } = open.value;
			// Not the address itself, which an assistant can know without asking.
			const expected = confirmationOf([accountId, email, seen]);
			if (confirmation !== expected) {
				const question = {
					title: `Remove ${email} from remit? Its drafts and the mail that waits to be sent are erased and cannot be restored.`,
					stays: "The mail and the calendars at the provider stay.",
				};
				return asJson(askToRemove(question, items, expected, confirmation));
			}
			return asJson(
				await deleteAccountFor(client, accountConfigId, accountId, email, seen),
			);
		},
	);

	server.registerTool(
		"disconnect_sign_in",
		{
			description:
				"Take the sign-in with a provider off an email account whose mail uses an app password, in two calls. Its connected calendars go from remit, and changes that have not reached the provider are erased for good; the calendars at the provider and the mail stay. The first call removes nothing: it answers with a question that names the account, the title and start of each of those changes in `calendarChanges`, and a confirmation. Put that question to the user with those changes, and call again with the confirmation only when they agree.",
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
			assertMailKeepsWorking(owned.value);
			const { email } = owned.value;
			const open = await readOpenChanges(accountId);
			if (!open.ok) return refused(open.refusal);
			const { items, confirmation: seen } = open.value;
			// Not what the API takes, which an assistant can read without asking.
			const expected = confirmationOf([accountId, seen]);
			if (confirmation !== expected) {
				const question = {
					title: `Take the sign-in off ${email}? Its connected calendars go from remit.`,
					stays: "The calendars at the provider and the mail stay.",
				};
				return asJson(askToRemove(question, items, expected, confirmation));
			}
			return asJson(
				await disconnectSignInFor(client, accountConfigId, accountId, seen),
			);
		},
	);
};
