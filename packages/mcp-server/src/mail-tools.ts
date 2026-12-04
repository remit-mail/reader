import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	CreateOutboxMessageInputSchema,
	InlineOutboxAttachmentInputSchema,
	OutboxMessageListResponseSchema,
	UpdateOutboxMessageInputSchema,
} from "@remit/api-zod-schemas";
import {
	completeOutboxAttachmentFor,
	createOutboxMessageFor,
	deleteOutboxMessageFor,
	getOutboxMessageFor,
	listOutboxMessagesFor,
	sendOutboxMessageFor,
	storeOutboxAttachmentFor,
	updateOutboxMessageFor,
} from "@remit/backend/outbox-operations";
import type { McpDeps } from "./deps.js";
import { asJson, toolError } from "./tool-result.js";

export const MCP_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

const outboxMessageId = CreateOutboxMessageInputSchema.shape.accountId.describe(
	"Outbox message identifier",
);
const outboxAttachmentId =
	CreateOutboxMessageInputSchema.shape.accountId.describe(
		"Outbox attachment identifier",
	);
const createOutboxMessageInput = CreateOutboxMessageInputSchema.omit({
	sendImmediately: true,
});
const continuationToken =
	OutboxMessageListResponseSchema.shape.continuationToken
		.unwrap()
		.describe("Continuation token from the prior page, or an empty string");
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = {
	readOnlyHint: false,
	destructiveHint: false,
	openWorldHint: false,
} as const;
const DELETE = { ...WRITE, destructiveHint: true } as const;

export const registerMailTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"create_outbox_message",
		{
			description: "Create a draft message.",
			inputSchema: createOutboxMessageInput.shape,
			annotations: WRITE,
		},
		async (input) =>
			asJson(
				await createOutboxMessageFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					input,
				),
			),
	);
	server.registerTool(
		"list_outbox_messages",
		{
			description: "List draft, queued, sent, and failed outgoing messages.",
			inputSchema: { continuationToken },
			annotations: READ_ONLY,
		},
		async ({ continuationToken }) =>
			asJson(
				await listOutboxMessagesFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					continuationToken || undefined,
				),
			),
	);
	server.registerTool(
		"get_outbox_message",
		{
			description: "Get one outgoing message and its attachments.",
			inputSchema: { outboxMessageId },
			annotations: READ_ONLY,
		},
		async ({ outboxMessageId }) =>
			asJson(
				await getOutboxMessageFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					outboxMessageId,
				),
			),
	);
	server.registerTool(
		"update_outbox_message",
		{
			description: "Change a draft message and the attachments it keeps.",
			inputSchema: {
				outboxMessageId,
				...UpdateOutboxMessageInputSchema.shape,
			},
			annotations: WRITE,
		},
		async ({ outboxMessageId, ...input }) =>
			asJson(
				await updateOutboxMessageFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					outboxMessageId,
					input,
				),
			),
	);
	server.registerTool(
		"delete_outbox_message",
		{
			description: "Delete a draft or failed outgoing message.",
			inputSchema: { outboxMessageId },
			annotations: DELETE,
		},
		async ({ outboxMessageId }) => {
			await deleteOutboxMessageFor(
				deps.client,
				accountConfigId,
				outboxMessageId,
			);
			return asJson({ deleted: true, outboxMessageId });
		},
	);
	server.registerTool(
		"send_outbox_message",
		{
			description:
				"Queue a draft message for sending. Success means the message is queued; get_outbox_message later shows sent, blocked (SMTP is disabled or has no usable credential), failed (the send failed), unfiled (delivery is uncertain, or the message was delivered but could not be filed to Sent), or the message is gone once it is filed to Sent. blocked, failed and unfiled carry the reason in lastError.",
			inputSchema: { outboxMessageId },
			annotations: { ...WRITE, openWorldHint: true },
		},
		async ({ outboxMessageId }) =>
			asJson(
				await sendOutboxMessageFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					outboxMessageId,
				),
			),
	);
	server.registerTool(
		"mint_outbox_attachment",
		{
			description:
				"Reserve and upload one attachment supplied as base64, up to 5 MiB. Complete it with complete_outbox_attachment before sending.",
			inputSchema: {
				outboxMessageId,
				...InlineOutboxAttachmentInputSchema.shape,
			},
			annotations: WRITE,
		},
		async ({ outboxMessageId, filename, contentType, contentBase64 }) => {
			const content = Buffer.from(atob(contentBase64), "latin1");
			if (content.byteLength > MCP_ATTACHMENT_MAX_BYTES) {
				return toolError("Attachment exceeds the 5 MiB inline size limit.");
			}
			const stored = await storeOutboxAttachmentFor(
				deps.client,
				accountConfigId,
				outboxMessageId,
				{ filename, contentType, content },
			);
			if ("body" in stored) return toolError(stored.body.message);
			return asJson(stored);
		},
	);
	server.registerTool(
		"complete_outbox_attachment",
		{
			description:
				"Confirm that an attachment upload is stored and ready to send.",
			inputSchema: { outboxMessageId, outboxAttachmentId },
			annotations: WRITE,
		},
		async ({ outboxMessageId, outboxAttachmentId }) => {
			const completed = await completeOutboxAttachmentFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				outboxMessageId,
				outboxAttachmentId,
			);
			return "body" in completed
				? toolError(completed.body.message)
				: asJson(completed);
		},
	);
};
