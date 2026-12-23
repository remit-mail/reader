import type { DescribeMessageResponse } from "@remit/api-openapi-types";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	MessageTextPendingError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import {
	type DescribedPart,
	renderablePart,
} from "@remit/data-ports/message-parts";
import { logger } from "@remit/logger";
import {
	BodyParseError,
	guardConnectionCursor,
	isCursorRebuildNeeded,
	isMessageBodySyncBroken,
	MailboxCursorPausedError,
	mayShowPicture,
	type PartFilter,
	readStoredParts,
	resolveFolderPlacement,
	withoutPictures,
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

/** What a byte of a stored part costs: the part itself, and a string of it. */
const BYTE_COST = 4;

export const tooLargeForHost = () =>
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
	filter?: PartFilter,
): Promise<
	{ state: "Ready"; texts: string[] } | { state: "TooLarge" | "Pending" }
> => {
	const stored = await readStoredParts(
		client,
		{ accountConfigId, accountId, message, logger, maxBytes, filter },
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
 * Makes something of the decoded text of a part. `make` gets HTML without the
 * pictures written into it, and how many characters that leaves out. Only when
 * the words it made may show such a picture does it get the whole HTML.
 */
export type MakeOfPart = <T>(
	part: DescribedPart,
	memoryBytes: number,
	make: (stored: string, leftOut: number) => T,
	wordsOf: (made: T) => string,
) => Promise<T>;

/**
 * A message whose text can be read, with its description and the way to make
 * something of a part. Fetches and repairs what storage does not hold. Throws 409
 * only while a later request can succeed, and 422 once none can, which includes a
 * part that takes more memory than the host has for a text.
 */
export const openMessageText = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<{
	description: Description;
	makeOfPart: MakeOfPart;
}> => {
	const description = await withFetchedBody(
		client,
		accountConfigId,
		accountId,
		await client.message.describe(messageId),
	);
	const [message] = description.message;
	if (!message.bodyStorageKey) throw new MessageTextPendingError(messageId);
	const readText = async (
		partPath: string,
		memoryBytes: number,
		filter?: PartFilter,
	): Promise<string> => {
		const read = await readTexts(
			client,
			accountConfigId,
			accountId,
			message,
			[partPath],
			Math.floor(memoryBytes / BYTE_COST),
			filter,
		);
		switch (read.state) {
			case "Ready":
				return read.texts[0];
			case "Pending":
				throw new MessageTextPendingError(messageId);
			case "TooLarge":
				throw tooLargeForHost();
		}
	};
	return {
		description,
		makeOfPart: async (
			{ partPath, mediaSubtype },
			memoryBytes,
			make,
			wordsOf,
		) => {
			if (mediaSubtype.toUpperCase() === "HTML") {
				let leftOut = 0;
				const html = await readText(partPath, memoryBytes, (stored) =>
					withoutPictures(stored, (characters) => {
						leftOut = characters;
					}),
				);
				const made = make(html, leftOut);
				if (leftOut === 0 || !mayShowPicture(wordsOf(made))) return made;
			}
			return make(await readText(partPath, memoryBytes), 0);
		},
	};
};
