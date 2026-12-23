import { isUtf8 } from "node:buffer";
import type { MessageTextResponse } from "@remit/api-openapi-types";
import type { BodyPartItem } from "@remit/data-ports";
import {
	MessageTextPendingError,
	NotFoundError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import {
	attachmentParts,
	type DescribedPart,
	encapsulatedParts,
	isAttachment,
	isEncapsulatedMessage,
} from "@remit/data-ports/message-parts";
import { logger } from "@remit/logger";
import {
	type ForwardedHeaders,
	forwardedHeaders,
	ownedMessages,
	readStoredParts,
} from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import { getContentSigner } from "../derive/contentSignature.js";
import { buildContentUrl } from "../derive/contentUrl.js";
import { linkOfMessage } from "../derive/messageLink.js";
import type { RemitClient } from "./data-client.js";
import { openMessageText } from "./message-body.js";
import { wholeText } from "./message-text-operations.js";
import { unwrap } from "./refusal.js";

/**
 * What a file takes in memory per byte on its way to an answer: the compressed
 * copy, the content, and its text at two bytes a character.
 */
const FILE_COST = 4;

export interface AttachmentSummary {
	attachmentId: string;
	filename?: string;
	mediaType: string;
	/** As the mail carries it: base64 makes a file a third larger. */
	sizeOctets: number;
}

const FORWARDED_MESSAGE_FILENAME = "Forwarded message.eml";

/** The name the reader sees. A forwarded message often has none of its own. */
export const responseFilename = (
	part: DescribedPart & Pick<BodyPartItem, "dispositionFilename">,
): string | undefined =>
	part.dispositionFilename ??
	(isEncapsulatedMessage(part) ? FORWARDED_MESSAGE_FILENAME : undefined);

const summaryOf = (part: BodyPartItem): AttachmentSummary => ({
	attachmentId: part.partPath,
	filename: responseFilename(part),
	mediaType: `${part.mediaType}/${part.mediaSubtype}`.toLowerCase(),
	sizeOctets: part.sizeOctets,
});

/** The attachments the app lists below a message. */
export const attachmentsOf = (
	parts: readonly BodyPartItem[],
): AttachmentSummary[] => attachmentParts(parts).map(summaryOf);

const isKnownCharset = (charset: string): boolean => {
	try {
		return new TextDecoder(charset).encoding !== "";
	} catch (error: unknown) {
		if (error instanceof RangeError) return false;
		throw error;
	}
};

/** Mail names charsets that do not exist, such as X-UNKNOWN. */
const charsetOf = (content: Buffer, declared: string | undefined): string => {
	if (declared && isKnownCharset(declared)) return declared;
	return isUtf8(content) ? "utf-8" : "windows-1252";
};

const FILE_TYPES = /^(?:image|audio|video)\/|^application\/pdf$/;

/** The text in a file, whatever its type says: a CSV often comes as a spreadsheet. */
const textIn = (
	content: Buffer,
	mediaType: string,
	charset: string | undefined,
): string | undefined => {
	const isText =
		mediaType.startsWith("text/") ||
		(!FILE_TYPES.test(mediaType) && isUtf8(content) && !content.includes(0));
	return isText
		? new TextDecoder(charsetOf(content, charset)).decode(content)
		: undefined;
};

export type AttachmentContent =
	| ({
			kind: "Message";
			/** Absent when the forwarded message is too large to read them from. */
			headers?: ForwardedHeaders;
			attachments: AttachmentSummary[];
	  } & Pick<MessageTextResponse, "source" | "text">)
	| { kind: "Text"; text: string }
	| { kind: "File"; content: Buffer }
	| { kind: "TooLarge" };

export interface OpenedAttachment {
	attachment: AttachmentSummary;
	link?: string;
	/** Opens the file itself. */
	downloadUrl: string;
	content: AttachmentContent;
}

/**
 * One attachment of a message, or of a message forwarded in it. A forwarded
 * message is read as a message: its headers, its text and its own attachments.
 */
export const openAttachmentFor = async (
	client: RemitClient<"sync" | "messageManagement" | "body">,
	config: ApiConfig,
	accountConfigId: string,
	messageId: string,
	attachmentId: string,
): Promise<OpenedAttachment> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const { description, read } = await openMessageText(
		client,
		accountConfigId,
		accountId,
		messageId,
	);
	const {
		message: [message],
		bodyPart: parts,
	} = description;
	const part = parts.find(
		(candidate) =>
			candidate.partPath === attachmentId && isAttachment(candidate),
	);
	if (!part) {
		throw new NotFoundError(
			`Message ${messageId} has no attachment ${attachmentId}`,
		);
	}
	const attachment = summaryOf(part);

	const contentOf = async (): Promise<AttachmentContent> => {
		const stored = await readStoredParts(
			client,
			{
				accountConfigId,
				accountId,
				message,
				logger,
				maxBytes: Math.floor(config.textMemoryBytes / FILE_COST),
			},
			[part.partPath],
		);
		if (stored.state === "Pending") {
			throw new MessageTextPendingError(messageId);
		}
		if (stored.state === "Broken") {
			throw new UnrecoverableBodyError(
				"The content of this message could not be retrieved.",
			);
		}
		const content = stored.state === "Ready" ? stored.contents[0] : undefined;
		const inside = isEncapsulatedMessage(part)
			? encapsulatedParts(parts, part.partPath)
			: [];
		if (inside.length > 0) {
			return {
				kind: "Message",
				...(content && { headers: await forwardedHeaders(content) }),
				...(await wholeText(inside, read, config.textMemoryBytes)),
				attachments: attachmentsOf(inside),
			};
		}
		if (!content) return { kind: "TooLarge" };
		const charset = description.bodyPartParameter.find(
			({ bodyPartId, parameterName }) =>
				bodyPartId === part.bodyPartId &&
				parameterName.toLowerCase() === "charset",
		)?.parameterValue;
		const text = textIn(content, attachment.mediaType, charset);
		return text === undefined
			? { kind: "File", content }
			: { kind: "Text", text };
	};

	const [content, link] = await Promise.all([
		contentOf(),
		client.threadMessage
			.findByMessageId(accountConfigId, messageId)
			.then((row) =>
				linkOfMessage(client, config.publicOrigin, accountId, row),
			),
	]);
	return {
		attachment,
		...link,
		downloadUrl: buildContentUrl({
			domain: config.contentDeliveryDomain,
			accountConfigId,
			accountId,
			messageId,
			partPath: part.partPath,
			sign: getContentSigner(config),
		}),
		content,
	};
};
