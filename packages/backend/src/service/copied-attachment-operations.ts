import type {
	CopyOutboxAttachmentInput,
	OutboxAttachmentResponse,
} from "@remit/api-openapi-types";
import type { BodyPartItem } from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { forwardedParts } from "@remit/data-ports/message-parts";
import {
	type CompleteOutboxAttachmentOutcome,
	ownedMessages,
	sanitizeAttachmentFilename,
} from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import type { RemitClient } from "./data-client.js";
import { responseFilename } from "./message-attachment-operations.js";
import { openMessageText, type ReadFile } from "./message-body.js";
import {
	type OutboxAttachmentRejectionResponse,
	refuseAttachment,
	toOutboxAttachmentResponse,
} from "./outbox-operations.js";
import { unwrap } from "./refusal.js";

/** A picture in a text often has no name, and a file on a draft needs one. */
const nameless = ({ mediaType, mediaSubtype }: BodyPartItem): string => {
	const name = mediaType.toUpperCase() === "IMAGE" ? "picture" : "attachment";
	const [extension] =
		mediaSubtype.toLowerCase().match(/^[a-z0-9]{2,5}(?=\+|$)/) ?? [];
	return extension ? `${name}.${extension}` : name;
};

export const copyPartToDraft = (
	client: RemitClient<never>,
	draft: { accountConfigId: string; outboxMessageId: string },
	part: BodyPartItem,
	readFile: ReadFile,
): Promise<CompleteOutboxAttachmentOutcome> =>
	client.outboxAttachment.copy({
		...draft,
		messageId: part.messageId,
		partPath: part.partPath,
		filename:
			sanitizeAttachmentFilename(responseFilename(part) ?? "") ??
			nameless(part),
		contentType: `${part.mediaType}/${part.mediaSubtype}`,
		read: (maxBytes) => readFile(part, maxBytes),
	});

export const copyOutboxAttachmentFor = async (
	client: RemitClient<"sync" | "messageManagement" | "body">,
	config: ApiConfig,
	accountConfigId: string,
	outboxMessageId: string,
	{ messageId, partPath }: CopyOutboxAttachmentInput,
): Promise<OutboxAttachmentResponse | OutboxAttachmentRejectionResponse> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const { description, readFile } = await openMessageText(
		client,
		accountConfigId,
		accountId,
		messageId,
	);
	const part = forwardedParts(description.bodyPart).find(
		(file) => file.partPath === partPath,
	);
	if (!part) {
		throw new NotFoundError(`Message ${messageId} has no file ${partPath}`);
	}
	const copied = await copyPartToDraft(
		client,
		{ accountConfigId, outboxMessageId },
		part,
		readFile,
	);
	return copied.outcome === "Rejected"
		? refuseAttachment(copied.rejection)
		: toOutboxAttachmentResponse(config)(copied.attachment);
};
