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
import {
	isEncapsulatedMessage,
	ownParts,
} from "@remit/data-ports/message-parts";
import { ContentDisposition, MessageDraftKind } from "@remit/domain-enums";
import { z } from "zod";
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
}).extend({
	addSignature: z
		.boolean()
		.optional()
		.describe(
			"Put the signature of the account under the text, as the app does. Leave it out when the text already ends with one.",
		),
});
const draftInput = CreateMessageDraftInputSchema.shape;
const contentBase64 = InlineOutboxAttachmentInputSchema.shape.contentBase64;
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
	"An unfiled message may already have arrived, or has. Tell the user why (lastError) and ask before it goes out a second time.";

/** A sent message leaves the outbox once it is filed, so its id stops working. */
const orGone = (error: unknown) => {
	if (!isNotFoundError(error)) throw error;
	return toolError(
		"No outgoing message has this id. If you sent it, it was delivered and is now in the Sent folder; otherwise it was deleted. Look in Sent before writing it again.",
	);
};

const bytesOf = (base64: string) => Buffer.from(atob(base64), "latin1");

/** What a forward does not take along, by the name the reader sees. */
const attachmentsOf = async (deps: McpDeps, messageId: string) =>
	ownParts(await deps.client.envelope.listBodyParts(messageId))
		.filter(
			(part) =>
				part.disposition === ContentDisposition.Attachment ||
				isEncapsulatedMessage(part),
		)
		.map(
			(part) =>
				part.dispositionFilename ??
				`${part.mediaType}/${part.mediaSubtype}`.toLowerCase(),
		);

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
		"create_message_draft",
		{
			description:
				"Create a draft that answers a message or forwards it, with the recipients, subject, thread, signature and quoted original filled in. It is not sent: show it to the user, then use send_outbox_message. A forward leaves the attachments of the original behind and names them in attachmentsLeftBehind.",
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
				accountId: draftInput.accountId.describe(
					"The account to send from. Absent: the account that received the message.",
				),
			},
			annotations: WRITE,
		},
		async ({ messageId, ...input }) => {
			const left =
				input.kind === MessageDraftKind.Forward
					? await attachmentsOf(deps, messageId)
					: [];
			const draft = await createMessageDraftFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				messageId,
				input,
			);
			return asJson({
				...draft,
				...(left.length > 0 && { attachmentsLeftBehind: left }),
			});
		},
	);
	server.registerTool(
		"update_outbox_message",
		{
			description: `Change a draft message and the attachments it keeps. When it has an htmlBody, that is what most recipients see: change textBody and htmlBody together, or set htmlBody to "" to send plain text. ${MAY_HAVE_ARRIVED} Changing it makes it a draft that can be sent again.`,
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
			description: `Queue a draft message for sending. Success means the message is queued; get_outbox_message later shows sent, blocked (SMTP is disabled or has no usable credential), failed (the send failed), unfiled (delivery is uncertain, or the message was delivered but could not be filed to Sent), or the message is gone once it is filed to Sent. blocked, failed and unfiled carry the reason in lastError. Sending an unfiled message is refused. ${MAY_HAVE_ARRIVED} Then change it with update_outbox_message and send it.`,
			inputSchema: { outboxMessageId },
			annotations: { ...WRITE, openWorldHint: true },
		},
		async ({ outboxMessageId }) =>
			sendOutboxMessageFor(
				deps.client,
				deps.apiConfig,
				accountConfigId,
				outboxMessageId,
				"Refuse",
			).then(asJson, orGone),
	);
	server.registerTool(
		"mint_outbox_attachment",
		{
			description:
				"Attach a file to a draft; the files of one message hold 25 MiB together. Up to 5 MiB: pass it as contentBase64. Larger: pass sizeBytes instead. That reserves the room and answers with an uploadUrl; PUT the raw file there, for example with curl -T, or send it with upload_outbox_attachment_part. A server behind its own sign-in page refuses the PUT, and takes parts. Either way, finish with complete_outbox_attachment before sending.",
			inputSchema: {
				outboxMessageId,
				...InlineOutboxAttachmentInputSchema.shape,
				contentBase64: contentBase64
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
				);
				return "body" in minted
					? toolError(minted.body.message)
					: asJson(minted);
			}
			const content = bytesOf(contentBase64);
			if (sizeBytes !== undefined && sizeBytes !== content.byteLength) {
				return toolError(
					`contentBase64 holds ${content.byteLength} of ${sizeBytes} bytes. To upload the file in parts, pass sizeBytes without contentBase64.`,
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
			);
			if ("body" in stored) return toolError(stored.body.message);
			return asJson(stored);
		},
	);
	server.registerTool(
		"upload_outbox_attachment_part",
		{
			description:
				"Upload the next part of a file that mint_outbox_attachment reserved with sizeBytes. Send the parts one after another, up to 5 MiB each, and complete the file with complete_outbox_attachment once storedBytes equals sizeBytes. A part can be sent again when its answer was lost.",
			inputSchema: {
				outboxMessageId,
				outboxAttachmentId,
				offsetBytes: z
					.number()
					.int()
					.min(0)
					.describe("Where this part starts: 0, then the last storedBytes"),
				contentBase64: contentBase64.describe(
					"The bytes of this part as base64",
				),
			},
			annotations: { ...WRITE, idempotentHint: true },
		},
		async ({ contentBase64, ...part }) =>
			asJson(
				await deps.client.outboxAttachment.storePart({
					accountConfigId,
					...part,
					content: bytesOf(contentBase64),
				}),
			),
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
