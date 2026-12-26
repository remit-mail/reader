import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	CreateMessageDraftInputSchema,
	CreateOutboxMessageInputSchema,
	InlineOutboxAttachmentInputSchema,
	MintOutboxAttachmentInputSchema,
	OutboxMessageListResponseSchema,
	UpdateOutboxMessageInputSchema,
} from "@remit/api-zod-schemas";
import { createMessageDraftFor } from "@remit/backend/message-draft-operations";
import {
	completeOutboxAttachmentFor,
	createOutboxMessageFor,
	deleteOutboxMessageFor,
	getOutboxMessageFor,
	listOutboxMessagesFor,
	mintOutboxAttachmentFor,
	sendOutboxMessageFor,
	storeOutboxAttachmentFor,
	updateOutboxMessageFor,
	withAccountSignature,
} from "@remit/backend/outbox-operations";
import { isNotFoundError } from "@remit/data-ports/errors";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { answered, asJson, toolError } from "./tool-result.js";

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
	missingOriginalId: true,
	draftKey: true,
}).extend({
	addSignature: z
		.boolean()
		.optional()
		.describe(
			"Put the signature of the account under the text, as the app does. Leave it out when the text already ends with one.",
		),
});
const draftInput = CreateMessageDraftInputSchema.shape;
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

const MAY_HAVE_ARRIVED =
	"A message with mayHaveArrived true may already have arrived, also when it is a draft or failed since, so changing or sending it here is refused. Tell the user why (lastError) and ask them: they can edit and send it from the Outbox in the app. Do not write it again as a new message unless they ask for that.";

/** A sent message leaves the outbox once it is filed, so its id stops working. */
const orGone = (error: unknown) => {
	if (!isNotFoundError(error)) return answered(error);
	return toolError(
		"No outgoing message has this id. It may have moved to another account under a new id: look for it in list_outbox_messages. Or it may have been sent and filed in the Sent folder, or deleted. Look in Sent before writing it again.",
	);
};

export const registerOutboxReadTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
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
			getOutboxMessageFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				outboxMessageId,
			).then(asJson, orGone),
	);
};

export const registerMailTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"create_outbox_message",
		{
			description:
				"Create a draft of a new message. To answer or forward a message, use create_message_draft.",
			inputSchema: createOutboxMessageInput.shape,
			annotations: WRITE,
		},
		async ({ addSignature, ...input }) =>
			asJson(
				await createOutboxMessageFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					addSignature
						? await withAccountSignature(deps.client, accountConfigId, input)
						: input,
				),
			),
	);
	server.registerTool(
		"update_outbox_message",
		{
			description: `Change a draft message and the attachments it keeps. When it has an htmlBody, that is what most recipients see: change textBody and htmlBody together, or set htmlBody to "" to send plain text. Another accountId moves the message to that account under a new outboxMessageId: use the one in the answer from then on, because the old one stops working. ${MAY_HAVE_ARRIVED}`,
			inputSchema: {
				outboxMessageId,
				...UpdateOutboxMessageInputSchema.shape,
				missingOriginalId:
					UpdateOutboxMessageInputSchema.shape.missingOriginalId.describe(
						"Pass null in the same call that puts the text of the original in a forward, once its files are in. Left out, it stays as it was.",
					),
			},
			annotations: WRITE,
		},
		async ({ outboxMessageId, ...input }) =>
			updateOutboxMessageFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				outboxMessageId,
				input,
				"Refuse",
			).then(asJson, answered),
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
			description: `Queue a draft message for sending. Read status in the answer: it is usually queued, but it can already be one of the others. get_outbox_message later shows sent, blocked (SMTP is disabled or has no usable credential), failed (the send failed), unfiled (delivery is uncertain, or the message was delivered but could not be filed to Sent), or the message is gone once it is filed to Sent. blocked, failed and unfiled carry the reason in lastError. A forward that has a missingOriginalId does not hold the whole message with that id, so sending it is refused: make a new draft of that message with create_message_draft, or ask the user before you send it withoutOriginal. ${MAY_HAVE_ARRIVED}`,
			inputSchema: {
				outboxMessageId,
				withoutOriginal: z
					.boolean()
					.optional()
					.describe(
						"Send a forward although its original is not in it, or not all of it. Only when the user chose that.",
					),
			},
			annotations: { ...WRITE, openWorldHint: true },
		},
		async ({ outboxMessageId, withoutOriginal }) =>
			sendOutboxMessageFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				outboxMessageId,
				"Refuse",
				withoutOriginal,
			).then(asJson, orGone),
	);
	server.registerTool(
		"mint_outbox_attachment",
		{
			description:
				"Attach a file to a draft; the files of one message hold 25 MiB together. Up to 5 MiB: pass it as contentBase64. Larger: pass sizeBytes instead. That reserves the room and answers with an uploadUrl; PUT the raw file there, for example with curl -T, before uploadExpiresAt. Either way, finish with complete_outbox_attachment before sending.",
			inputSchema: {
				outboxMessageId,
				...InlineOutboxAttachmentInputSchema.shape,
				contentBase64: InlineOutboxAttachmentInputSchema.shape.contentBase64
					.optional()
					.describe("The whole file as base64, up to 5 MiB"),
				sizeBytes: MintOutboxAttachmentInputSchema.shape.sizeBytes
					.int()
					.optional()
					.describe("Exact size of a file that is uploaded after this call"),
			},
			annotations: WRITE,
		},
		async ({
			outboxMessageId,
			filename,
			contentType,
			contentBase64,
			sizeBytes,
		}) => {
			if (contentBase64 === undefined) {
				if (sizeBytes === undefined) {
					return toolError("Pass the file as contentBase64, or its sizeBytes.");
				}
				const minted = await mintOutboxAttachmentFor(
					deps.client,
					accountConfigId,
					outboxMessageId,
					{ filename, contentType, sizeBytes },
					"Refuse",
				);
				return "body" in minted
					? toolError(minted.body.message)
					: asJson(minted);
			}
			const content = Buffer.from(atob(contentBase64), "latin1");
			if (sizeBytes !== undefined && sizeBytes !== content.byteLength) {
				return toolError(
					`contentBase64 holds ${content.byteLength} of ${sizeBytes} bytes. Pass the whole file, or sizeBytes alone to get an uploadUrl.`,
				);
			}
			if (content.byteLength > MCP_ATTACHMENT_MAX_BYTES) {
				return toolError("Attachment exceeds the 5 MiB inline size limit.");
			}
			const stored = await storeOutboxAttachmentFor(
				deps.client,
				accountConfigId,
				outboxMessageId,
				{ filename, contentType, content },
				"Refuse",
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
				"Refuse",
			);
			return "body" in completed
				? toolError(completed.body.message)
				: asJson(completed);
		},
	);
};

/** The draft holds the quoted original, so this takes permission to read too. */
export const registerMessageDraftTool = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"create_message_draft",
		{
			description:
				"Create a draft that answers a message or forwards it, with the recipients, subject, thread, signature and quoted original filled in. It is not sent: show it to the user, then use send_outbox_message. A forward brings the files and pictures of the original. attachmentsLeftBehind says what could not come along and why: tell the user before you send it.",
			inputSchema: {
				messageId: z
					.string()
					.min(1)
					.describe("The message to answer or forward"),
				kind: draftInput.kind.describe(
					"Reply answers the sender, ReplyAll everybody on the message, Forward passes it on",
				),
				textBody: draftInput.textBody.describe(
					"What to say above the signature and the quote. Leave both out of it.",
				),
				toAddresses: draftInput.toAddresses.describe(
					"Needed for a forward. Added to the recipients of a reply.",
				),
				ccAddresses: draftInput.ccAddresses.describe(
					"Who gets a copy, besides those of a ReplyAll.",
				),
				bccAddresses: draftInput.bccAddresses.describe(
					"Who gets a copy that nobody else sees.",
				),
				accountId: draftInput.accountId.describe(
					"The account to send from. Absent: the account that received the message.",
				),
			},
			annotations: WRITE,
		},
		async ({ messageId, ...input }) =>
			createMessageDraftFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				messageId,
				input,
			).then(asJson, answered),
	);
};
