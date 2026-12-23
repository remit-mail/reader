import type { MessageTextResponse } from "@remit/api-openapi-types";
import { costOf, memoryOf, type Take } from "@remit/data-ports/memory";
import {
	type DescribedPart,
	htmlPart,
	plainTextPart,
} from "@remit/data-ports/message-parts";
import { htmlToText, ownedMessages } from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import { linkOfMessage } from "../derive/messageLink.js";
import type { RemitClient } from "./data-client.js";
import { openMessageText, tooLargeForHost } from "./message-body.js";
import { unwrap } from "./refusal.js";

/**
 * What a character of the text costs on its way to the answer, measured on Node 26
 * with text made to be expensive. A character JSON writes with two is twice that,
 * and a control character takes six. One emoji makes every string two bytes wide.
 */
const ANSWER_COST = { any: 4, line: 4, tab: 4, escaped: 4, control: 12 };
/** What a character of HTML costs beside the text that is made from it. */
const HTML_COST = 4;

/**
 * Plain text goes first, because it needs no conversion, and its first part is
 * stored with the text of the whole message. Blank plain text beside HTML is a
 * sender's placeholder, so the HTML answers instead.
 */
const SOURCES = [
	{
		source: "Plain",
		partOf: plainTextPart,
		toText: (stored: string, take: Take) => {
			take(costOf(stored, ANSWER_COST));
			return stored;
		},
	},
	{
		source: "Html",
		partOf: htmlPart,
		toText: (stored: string, take: Take) => {
			take(stored.length * HTML_COST);
			return htmlToText(stored, (piece) => take(costOf(piece, ANSWER_COST)));
		},
	},
] as const;

/** The whole text of a message out of its parts, and which part it came from. */
export const wholeText = async (
	parts: readonly DescribedPart[],
	read: (
		partPaths: readonly string[],
		memoryBytes: number,
	) => Promise<string[]>,
	memoryBytes: number,
): Promise<Pick<MessageTextResponse, "source" | "text">> => {
	for (const { source, partOf, toText } of SOURCES) {
		const part = partOf(parts);
		if (!part) continue;
		const [stored] = await read([part.partPath], memoryBytes);
		const text = toText(stored, memoryOf(memoryBytes, tooLargeForHost));
		if (text.trim() !== "") return { source, text };
	}
	return { source: "None", text: "" };
};

/** The whole text of a message of `accountId`, and the description it came from. */
export const readMessageText = async (
	client: RemitClient<"sync" | "messageManagement" | "body">,
	config: Pick<ApiConfig, "textMemoryBytes">,
	accountConfigId: string,
	accountId: string,
	messageId: string,
) => {
	const { description, read } = await openMessageText(
		client,
		accountConfigId,
		accountId,
		messageId,
	);
	return {
		description,
		...(await wholeText(description.bodyPart, read, config.textMemoryBytes)),
	};
};

export const getMessageTextFor = async (
	client: RemitClient<"sync" | "messageManagement" | "body">,
	config: Pick<ApiConfig, "publicOrigin" | "textMemoryBytes">,
	accountConfigId: string,
	messageId: string,
): Promise<MessageTextResponse> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const [{ source, text }, link] = await Promise.all([
		readMessageText(client, config, accountConfigId, accountId, messageId),
		client.threadMessage
			.findByMessageId(accountConfigId, messageId)
			.then((row) =>
				linkOfMessage(client, config.publicOrigin, accountId, row),
			),
	]);
	return { messageId, ...link, source, text };
};
