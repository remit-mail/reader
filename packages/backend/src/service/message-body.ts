import type { DescribeMessageResponse } from "@remit/api-openapi-types";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	MessageTextPendingError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import { renderablePart } from "@remit/data-ports/message-parts";
import { logger } from "@remit/logger";
import {
	BodyParseError,
	guardConnectionCursor,
	isCursorRebuildNeeded,
	isMessageBodySyncBroken,
	MailboxCursorPausedError,
	readStoredParts,
	resolveFolderPlacement,
} from "@remit/mailbox-service";
import type { RemitClient } from "./data-client.js";

const unreadableBody = () =>
	new UnrecoverableBodyError(
		"This message's content could not be retrieved. Please report this issue.",
	);

/**
 * Fetch the body of a message that has none stored and store it. False when the
 * mailbox cursor is paused, which a later request may find settled.
 */
export const backfillMessageBody = async (
	client: RemitClient<"sync" | "messageManagement">,
	accountConfigId: string,
	mailbox: MailboxItem,
	messageId: string,
): Promise<boolean> => {
	const { accountId, mailboxId } = mailbox;
	const skipped = (cursorState: MailboxItem["cursorState"]): false => {
		logger.debug(
			{ accountId, mailboxId, messageId, cursorState },
			"Mailbox cursor not normal; skipping IMAP body backfill for this request",
		);
		return false;
	};
	// Saves opening a connection. guardConnectionCursor is what guarantees that
	// no stale UID is read.
	if (isCursorRebuildNeeded(mailbox.cursorState)) {
		return skipped(mailbox.cursorState);
	}
	const folder = {
		mailboxId,
		fullPath: mailbox.fullPath,
		initialSyncCompletedAt: mailbox.initialSyncCompletedAt,
		createdAt: mailbox.createdAt,
		placement: await resolveFolderPlacement(
			client.mailboxSpecialUse,
			accountId,
			mailboxId,
		),
	};
	const scope = await client.createConnectionScope(accountId);
	const connection = guardConnectionCursor(
		await scope.getConnection(),
		{ mailboxService: client.mailbox },
		accountId,
		mailbox,
	);
	return client.bodySync
		.fetchAndGetBody(messageId, accountId, accountConfigId, folder, () =>
			Promise.resolve(connection),
		)
		.then(
			() => true,
			(error: unknown) => {
				if (error instanceof MailboxCursorPausedError) {
					return skipped(error.state);
				}
				throw error;
			},
		)
		.finally(() => scope.disconnect());
};

/**
 * What a text costs in memory on its way to an answer, measured on Node 26 with
 * markup made to be expensive. A byte costs four: the stored part, the string
 * and the answer. A control character is six bytes in JSON, held twice. A line
 * break, a tab, a quote and a backslash are two, in an answer that takes two bytes
 * for every character once the text has one outside Latin-1. Turning
 * HTML into something else builds an object for every tag, attribute, word and
 * entity. A quote writes `"` and `>` as entities, in the text and the HTML of the
 * draft.
 */
const BYTE_COST = 4;
const CONTROL_COST = 12;
const CONVERSION_COST = {
	AsWritten: { tag: 0, attribute: 0, word: 0, escaped: 0, doubled: 4 },
	HtmlToText: { tag: 260, attribute: 160, word: 20, escaped: 0, doubled: 4 },
	Quote: { tag: 260, attribute: 160, word: 70, escaped: 40, doubled: 0 },
};
const DOUBLED = new Set(["\n", "\r", "\t", '"', "\\"]);

export interface TextUse {
	conversion: keyof typeof CONVERSION_COST;
	/** The memory the host has for one text. */
	memoryBytes: number;
}

const memoryNeeded = (
	text: string,
	conversion: TextUse["conversion"],
): number => {
	const { tag, attribute, word, escaped, doubled } =
		CONVERSION_COST[conversion];
	let needed = text.length * BYTE_COST;
	let inTag = false;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i];
		if (DOUBLED.has(char)) needed += doubled;
		if (char === '"' || char === ">" || char === "\\") needed += escaped;
		if (char === "<") {
			needed += tag;
			inTag = true;
		} else if (char === ">") inTag = false;
		else if (char === "&") needed += word;
		else if (char === " " || char === "\n" || char === "\r" || char === "\t") {
			needed += inTag ? attribute : word;
		} else if (char < " ") needed += CONTROL_COST;
	}
	return needed;
};

const tooLargeForHost = () =>
	new UnrecoverableBodyError(
		"This message is too large for this server: reading its text takes more memory than the server has for it.",
	);

type BodyClient = RemitClient<"sync" | "messageManagement" | "body">;
type Description = Awaited<ReturnType<BodyClient["message"]["describe"]>>;

/**
 * The same description, or a new one when the body was never stored and has been
 * fetched now. It still has no `bodyStorageKey` when the mailbox cursor is
 * paused. 422 for a body that cannot be had: the worker gave up on it, or its
 * mail cannot be parsed.
 */
export const withFetchedBody = async (
	client: RemitClient<"sync" | "messageManagement">,
	accountConfigId: string,
	accountId: string,
	description: Description,
): Promise<Description> => {
	const [message] = description.message;
	if (message.bodyStorageKey) return description;
	const { messageId } = message;
	if (
		await isMessageBodySyncBroken(
			client.storage,
			accountConfigId,
			accountId,
			messageId,
		)
	) {
		throw unreadableBody();
	}
	const mailbox = await client.mailbox.get(accountId, message.mailboxId);
	const fetched = await backfillMessageBody(
		client,
		accountConfigId,
		mailbox,
		messageId,
	).catch((error: unknown) => {
		throw error instanceof BodyParseError ? unreadableBody() : error;
	});
	return fetched ? client.message.describe(messageId) : description;
};

const readTexts = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	message: MessageItem,
	partPaths: readonly string[],
	maxBytes: number,
): Promise<
	{ state: "Ready"; texts: string[] } | { state: "TooLarge" | "Pending" }
> => {
	const stored = await readStoredParts(
		client,
		{ accountConfigId, accountId, message, logger, maxBytes },
		partPaths,
	);
	if (stored.state === "Broken") throw unreadableBody();
	if (stored.state !== "Ready") return stored;
	// Decodes as a browser decodes the content URL: a byte order mark goes.
	const texts = stored.contents.map((content) =>
		new TextDecoder().decode(content),
	);
	return { state: "Ready", texts };
};

/**
 * The most text a description carries. A larger one is read from its content
 * URL, which streams it. Building the answer holds four to six times the text,
 * against 128 MB on a Cloudflare host. JSON writes a control character as six
 * bytes, and a Lambda proxy escapes that answer once more, so a byte of text can
 * take seven: at most 5.25 MiB here, which leaves room under Lambda's 6 MB.
 */
const MAX_DESCRIBED_BODY_BYTES = 768 * 1024;

/**
 * The text a description carries, undefined when it is over the limit. The
 * stored size decides, because the pictures inside a mail are part of its stored
 * HTML and `sizeOctets` leaves them out.
 */
export const describedText = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	{ message: [message], bodyPart }: Description,
): Promise<DescribeMessageResponse["body"]> => {
	const part = renderablePart(bodyPart);
	const read = await readTexts(
		client,
		accountConfigId,
		accountId,
		message,
		part ? [part.partPath] : [],
		MAX_DESCRIBED_BODY_BYTES,
	);
	if (!part) return { state: "None" };
	const { partPath } = part;
	switch (read.state) {
		case "Ready":
			return { state: "Ready", partPath, content: read.texts[0] };
		case "Pending":
			return { state: "Pending", partPath };
		case "TooLarge":
			return undefined;
	}
};

/**
 * A message whose text can be read, with its description and the way to read its
 * parts, decoded and whole. Fetches and repairs what storage does not hold.
 * Throws 409 only while a later request can succeed, and 422 once none can,
 * which includes a text that needs more memory than the host has for it.
 */
export const openMessageText = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<{
	description: Description;
	read: (partPaths: readonly string[], use: TextUse) => Promise<string[]>;
}> => {
	const description = await withFetchedBody(
		client,
		accountConfigId,
		accountId,
		await client.message.describe(messageId),
	);
	const [message] = description.message;
	if (!message.bodyStorageKey) throw new MessageTextPendingError(messageId);
	return {
		description,
		read: async (partPaths, { conversion, memoryBytes }) => {
			const read = await readTexts(
				client,
				accountConfigId,
				accountId,
				message,
				partPaths,
				Math.floor(memoryBytes / BYTE_COST),
			);
			switch (read.state) {
				case "Ready":
					if (
						read.texts.some(
							(text) => memoryNeeded(text, conversion) > memoryBytes,
						)
					) {
						throw tooLargeForHost();
					}
					return read.texts;
				case "Pending":
					throw new MessageTextPendingError(messageId);
				case "TooLarge":
					throw tooLargeForHost();
			}
		},
	};
};
