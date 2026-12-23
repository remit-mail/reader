import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { openAttachmentFor } from "@remit/backend/message-attachment-operations";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { textPart } from "./text-part.js";
import { toolError } from "./tool-result.js";

/**
 * How much of a file one answer holds. A multiple of three, so the base64 of
 * the parts joins into that of the file, and small enough for a model to take
 * it as an image.
 */
export const FILE_PART_BYTES = 3 * 1024 * 1024;

const VIEWABLE_IMAGE = /^image\/(?:png|jpeg|gif|webp)$/;

export const registerAttachmentTool = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"get_attachment",
		{
			description:
				"Open one attachment of a message. Text, such as a CSV or a calendar file, comes as text; an image as an image; a forwarded message as a message with its own attachments, which this tool opens too; any other file as base64. headersLeftOut lists the headers of a forwarded message that are too long to read here, so say that they are missing and point the user to downloadUrl. When truncated is true there is more: call again with nextOffset as offset. downloadUrl is for the user, to open or save the file; some servers ask them to sign in for it.",
			inputSchema: {
				messageId: z.string().min(1).describe("Message that carries it"),
				attachmentId: z
					.string()
					.min(1)
					.describe("attachmentId from the attachments of get_message"),
				offset: z
					.number()
					.int()
					.min(0)
					.optional()
					.describe("nextOffset of the previous part"),
			},
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async ({
			messageId,
			attachmentId,
			offset = 0,
		}): Promise<CallToolResult> => {
			const { attachment, link, downloadUrl, content } =
				await openAttachmentFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					messageId,
					attachmentId,
				);
			const { filename, mediaType } = attachment;
			const answer = (
				value: Record<string, unknown>,
				...file: CallToolResult["content"]
			): CallToolResult => ({
				content: [
					{
						type: "text",
						text: JSON.stringify({
							messageId,
							link,
							attachmentId,
							filename,
							mediaType,
							downloadUrl,
							...value,
						}),
					},
					...file,
				],
			});

			switch (content.kind) {
				case "Message": {
					const { headers, source, text, attachments } = content;
					const { leftOut, ...read } = headers;
					return answer({
						...read,
						...(leftOut.length > 0 && { headersLeftOut: leftOut }),
						attachments,
						textSource: source,
						...textPart(text, offset),
					});
				}
				case "Text":
					return answer({ ...textPart(content.text, offset) });
				case "TooLarge":
					return toolError(
						`This attachment is too large for this server to hand over here. The user can open it at ${downloadUrl}`,
					);
				case "File": {
					const sizeBytes = content.content.byteLength;
					const part = content.content.subarray(
						offset,
						offset + FILE_PART_BYTES,
					);
					const nextOffset = offset + part.byteLength;
					const isWhole = part.byteLength === sizeBytes;
					const data = part.toString("base64");
					return answer(
						{
							sizeBytes,
							truncated: nextOffset < sizeBytes,
							...(nextOffset < sizeBytes && { nextOffset }),
						},
						isWhole && VIEWABLE_IMAGE.test(mediaType)
							? { type: "image", data, mimeType: mediaType }
							: {
									type: "resource",
									resource: {
										uri: downloadUrl,
										// A part of a file is no file of its type.
										mimeType: isWhole ? mediaType : "application/octet-stream",
										blob: data,
									},
								},
					);
				}
			}
		},
	);
};
