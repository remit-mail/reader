import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	AddressResponseSchema,
	AddressTrustFlagSchema,
	AppointFolderRoleInputSchema,
	BulkMessageInputSchema,
	BulkUpdateFlagsInputSchema,
	CanonicalMailboxRoleSchema,
	LabelResponseSchema,
	OrganizeInputSchema,
	TestConnectionInputSchema,
	UpdateAddressInputSchema,
	UpdateFlagsInputSchema,
	UpdateLabelInputSchema,
	UpdateMessageLabelsInputSchema,
} from "@remit/api-zod-schemas";
import { appointFolderRoleFor } from "@remit/backend/account-operations";
import {
	searchAddressesFor,
	updateAddressFor,
} from "@remit/backend/address-operations";
import { updateLabelFor } from "@remit/backend/label-operations";
import {
	getRawMessageFor,
	notSpamFor,
	reportSpamFor,
	updateFlagsFor,
	updateMessageFlagsFor,
	updateMessageLabelsFor,
} from "@remit/backend/message-action-operations";
import { linkOfMessage } from "@remit/backend/message-link";
import { previewOrganizeFor } from "@remit/backend/organize";
import { NotFoundError } from "@remit/data-ports/errors";
import { ownedMessages } from "@remit/mailbox-service";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { readMessageRefs } from "./message-refs.js";
import { asJson } from "./tool-result.js";

const accountId = TestConnectionInputSchema.shape.accountId.unwrap();
const messageId = BulkMessageInputSchema.shape.messageIds.element;
const addressId = AddressResponseSchema.shape.addressId;
const labelId = LabelResponseSchema.shape.labelId;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const READ_EXTERNAL = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;
const ACTION_WRITE = { ...WRITE, idempotentHint: false } as const;

export const registerMailActionReadTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"get_raw_message",
		{
			description: "Get the raw RFC822/MIME source of a message.",
			annotations: READ_EXTERNAL,
			inputSchema: { messageId },
		},
		async ({ messageId }) => {
			const { client, apiConfig } = deps;
			const owned = await ownedMessages(
				client,
				[messageId],
				accountConfigId,
				"read",
			);
			if (!owned.ok) {
				throw new NotFoundError(`Message not found: ${messageId}`);
			}
			const { raw } = await getRawMessageFor(
				client,
				accountConfigId,
				messageId,
			);
			const link = await linkOfMessage(
				client,
				apiConfig.publicOrigin,
				owned.value,
				await client.threadMessage.findByMessageId(accountConfigId, messageId),
			);
			return asJson({ messageId, ...link, raw });
		},
	);
	server.registerTool(
		"preview_organize",
		{
			description:
				"Preview the messages an organize rule would change without applying it.",
			annotations: READ_ONLY,
			inputSchema: { accountId, ...OrganizeInputSchema.shape },
		},
		async ({ accountId, ...input }) =>
			asJson(
				await previewOrganizeFor(
					deps.client,
					accountConfigId,
					accountId,
					input,
				),
			),
	);
	server.registerTool(
		"search_addresses",
		{
			description: "Search saved sender and recipient addresses.",
			annotations: READ_ONLY,
			inputSchema: {
				q: z.string(),
				limit: z.number().int().optional(),
				flag: AddressTrustFlagSchema.optional(),
			},
		},
		async (input) =>
			asJson(await searchAddressesFor(deps.client, accountConfigId, input)),
	);
};

export const registerMailActionWriteTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
	userId: string,
): void => {
	/** The change, and the id and link of every message it was about. */
	const naming = async <T extends object>(
		messageIds: readonly string[],
		change: () => Promise<T>,
	) => {
		const ids = [...new Set(messageIds)];
		const { refOf } = await readMessageRefs(deps, accountConfigId, ids);
		return asJson({ ...(await change()), messages: ids.map(refOf) });
	};

	server.registerTool(
		"update_message_flags",
		{
			description: "Change read, starred, or star-color flags on one message.",
			annotations: WRITE,
			inputSchema: { messageId, ...UpdateFlagsInputSchema.shape },
		},
		async ({ messageId, ...input }) => {
			const { refOf } = await readMessageRefs(deps, accountConfigId, [
				messageId,
			]);
			return asJson({
				...refOf(messageId),
				...(await updateMessageFlagsFor(
					deps.client,
					accountConfigId,
					messageId,
					input,
				)),
			});
		},
	);
	server.registerTool(
		"update_flags",
		{
			description: "Change read, starred, or star-color flags on messages.",
			annotations: WRITE,
			inputSchema: BulkUpdateFlagsInputSchema.shape,
		},
		async (input) =>
			naming(input.messageIds, () =>
				updateFlagsFor(deps.client, accountConfigId, input),
			),
	);
	server.registerTool(
		"update_message_labels",
		{
			description: "Apply or remove a label on messages.",
			annotations: WRITE,
			inputSchema: UpdateMessageLabelsInputSchema.shape,
		},
		async (input) =>
			naming(input.messageIds, () =>
				updateMessageLabelsFor(deps.client, accountConfigId, input),
			),
	);
	server.registerTool(
		"report_spam",
		{
			description:
				"Report messages as spam, block their senders, and move them to Junk.",
			annotations: ACTION_WRITE,
			inputSchema: BulkMessageInputSchema.shape,
		},
		async (input) =>
			naming(input.messageIds, () =>
				reportSpamFor(deps.client, accountConfigId, userId, input),
			),
	);
	server.registerTool(
		"not_spam",
		{
			description: "Undo spam reports and move messages out of Junk.",
			annotations: ACTION_WRITE,
			inputSchema: BulkMessageInputSchema.shape,
		},
		async (input) =>
			naming(input.messageIds, () =>
				notSpamFor(deps.client, accountConfigId, userId, input),
			),
	);
	server.registerTool(
		"appoint_folder_role",
		{
			description:
				"Appoint or clear the folder that fills a canonical account role.",
			annotations: WRITE,
			inputSchema: {
				accountId,
				role: CanonicalMailboxRoleSchema,
				...AppointFolderRoleInputSchema.shape,
			},
		},
		async ({ accountId, role, ...input }) =>
			asJson(
				await appointFolderRoleFor(
					deps.client,
					accountConfigId,
					accountId,
					role,
					input,
				),
			),
	);
	server.registerTool(
		"update_label",
		{
			description: "Change a label's name and color.",
			annotations: WRITE,
			inputSchema: {
				accountId,
				labelId,
				...UpdateLabelInputSchema.shape,
			},
		},
		async ({ accountId, labelId, ...input }) =>
			asJson(
				await updateLabelFor(
					deps.client,
					accountConfigId,
					accountId,
					labelId,
					input,
				),
			),
	);
	server.registerTool(
		"update_address",
		{
			description: "Set or clear saved flags for an address.",
			annotations: ACTION_WRITE,
			inputSchema: { addressId, ...UpdateAddressInputSchema.shape },
		},
		async ({ addressId, ...input }) =>
			asJson(
				await updateAddressFor(deps.client, accountConfigId, addressId, input),
			),
	);
};
