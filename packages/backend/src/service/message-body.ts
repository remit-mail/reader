import type { Readable } from "node:stream";
import type { DescribeMessageResponse } from "@remit/api-openapi-types";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	HTTPError,
	MessageTextPendingError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import {
	type DescribedPart,
	renderablePart,
	textParts,
} from "@remit/data-ports/message-parts";
import { QuarantineFailureCode, TransferEncoding } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	BodyParseError,
	guardConnectionCursor,
	isCursorRebuildNeeded,
	isMessageBodySyncBroken,
	MailboxCursorPausedError,
	MailConnectionError,
	openStoredPart,
	type PartFilter,
	readPartsAtHand,
	readStoredParts,
	readSyncChoice,
	resolveFolderPlacement,
	type StoredParts,
	withoutPictures,
} from "@remit/mailbox-service";
import type { RemitClient } from "./data-client.js";

const unreadableBody = () =>
	new UnrecoverableBodyError(
		"This message's content could not be retrieved. Please report this issue.",
	);

/** 422 for a mail that this server cannot read. Any other error stays as it is. */
const refuseUnreadable = (error: unknown): never => {
	if (!(error instanceof BodyParseError)) throw error;
	throw error.failureCode === QuarantineFailureCode.TooLarge
		? tooLargeForHost()
		: unreadableBody();
};

/**
 * Fetch the body of a message that has none stored and store it. False when the
 * mailbox cursor is paused, which a later request may find settled. 422 when its
 * mail cannot be parsed or has too much text for this server.
 */
export const backfillMessageBody = async (
	client: RemitClient<"sync">,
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
		uidValidity: mailbox.uidValidity,
		initialSyncCompletedAt: mailbox.initialSyncCompletedAt,
		createdAt: mailbox.createdAt,
		placement: await resolveFolderPlacement(
			client.mailboxSpecialUse,
			accountId,
			mailboxId,
		),
		readAgainFrom: (
			await readSyncChoice(client.accountSetting, {
				accountConfigId,
				accountId,
			})
		).chosenAt,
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
				return refuseUnreadable(error);
			},
		)
		.finally(() => scope.disconnect());
};

/** What a byte of a stored part costs: the part itself, and a string of it. */
const BYTE_COST = 4;

export const tooLargeForHost = () =>
	new UnrecoverableBodyError(
		"This message is too large for this server to show. You can still open it in another mail app.",
	);

type BodyClient = RemitClient<"sync" | "body">;
type Description = Awaited<ReturnType<BodyClient["message"]["describe"]>>;

/** The least that is left of a text once its transfer encoding is taken off. */
const LEAST_DECODED: Partial<Record<string, number>> = {
	[TransferEncoding.Base64]: 0.7,
	[TransferEncoding.QuotedPrintable]: 1 / 3,
};

const leastTextBytes = (parts: Description["bodyPart"]): number =>
	textParts(parts).reduce(
		(bytes, { sizeOctets, transferEncoding }) =>
			bytes + sizeOctets * (LEAST_DECODED[transferEncoding] ?? 1),
		0,
	);

/**
 * The same description, or a new one when the body was never stored and has been
 * fetched now. It still has no `bodyStorageKey` when the mailbox cursor is
 * paused. 422 for a body that cannot be had: its mail cannot be parsed, it has too
 * much text for this server, or the worker gave up on it and this try failed too. A
 * mail whose parts say that its text is too large is not fetched for it.
 */
export const withFetchedBody = async (
	client: RemitClient<"sync">,
	accountConfigId: string,
	accountId: string,
	description: Description,
): Promise<Description> => {
	const [message] = description.message;
	if (message.bodyStorageKey) return description;
	if (leastTextBytes(description.bodyPart) > client.maxMailTextBytes) {
		throw tooLargeForHost();
	}
	const { messageId } = message;
	const mailbox = await client.mailbox.get(accountId, message.mailboxId);
	const fetched = await backfillMessageBody(
		client,
		accountConfigId,
		mailbox,
		messageId,
	).catch(async (error: unknown) => {
		if (error instanceof HTTPError || error instanceof MailConnectionError) {
			throw error;
		}
		const isGivenUp = await isMessageBodySyncBroken(
			client.storage,
			accountConfigId,
			accountId,
			messageId,
		);
		throw isGivenUp ? unreadableBody() : error;
	});
	return fetched ? client.message.describe(messageId) : description;
};

type ReadyParts = Extract<StoredParts, { state: "Ready" }>;

const readParts = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	message: MessageItem,
	partPaths: readonly string[],
	maxBytes: number,
	filter?: PartFilter,
): Promise<ReadyParts | { state: "TooLarge" | "Pending" }> => {
	const stored = await readStoredParts(
		client,
		{ accountConfigId, accountId, message, logger, maxBytes, filter },
		partPaths,
	).catch(refuseUnreadable);
	if (stored.state === "Broken") throw unreadableBody();
	return stored;
};

/** Decodes as a browser decodes the content URL: a byte order mark goes. */
const textOf = (content: Buffer | undefined): string =>
	new TextDecoder().decode(content);

/**
 * The most text a description carries. A larger one is read from its content
 * URL, which streams it. Building the answer holds four to six times the text,
 * against 128 MB on a Cloudflare host. JSON writes a control character as six
 * bytes, and a Lambda proxy escapes that answer once more, so a byte of text can
 * take seven: at most 5.25 MiB here, which leaves room under Lambda's 6 MB.
 */
const MAX_DESCRIBED_BODY_BYTES = 768 * 1024;

const describedPartPaths = (bodyPart: Description["bodyPart"]): string[] => {
	const part = renderablePart(bodyPart);
	return part ? [part.partPath] : [];
};

/**
 * What `describedText` needs of storage, when it is there already. It only reads,
 * under the config of the caller, so it can start beside the check that the message
 * is theirs. Its answer is for after that check.
 */
export const textAtHand = async (
	client: RemitClient<never>,
	accountConfigId: string,
	listedIn: string | undefined,
	{ message: [message], bodyPart }: Description,
): ReturnType<typeof readPartsAtHand> => {
	if (listedIn === undefined || !message.bodyStorageKey) return undefined;
	const accountId = await client.mailbox.resolveAccountId(listedIn);
	if (accountId === null) return undefined;
	return readPartsAtHand(
		client.storage,
		{
			accountConfigId,
			accountId,
			messageId: message.messageId,
			bodyParts: bodyPart,
			maxBytes: MAX_DESCRIBED_BODY_BYTES,
		},
		describedPartPaths(bodyPart),
	);
};

/**
 * The text a description carries, undefined when it is over the limit. The
 * stored size decides, because the pictures inside a mail are part of its stored
 * HTML and `sizeOctets` leaves them out. What is not `atHand` is fetched and
 * repaired here.
 */
export const describedText = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	{ message: [message], bodyPart }: Description,
	atHand: ReturnType<typeof textAtHand>,
): Promise<DescribeMessageResponse["body"]> => {
	const part = renderablePart(bodyPart);
	const read =
		(await atHand) ??
		(await readParts(
			client,
			accountConfigId,
			accountId,
			message,
			describedPartPaths(bodyPart),
			MAX_DESCRIBED_BODY_BYTES,
		));
	if (!part) return { state: "None" };
	const { partPath } = part;
	switch (read.state) {
		case "Ready":
			return { state: "Ready", partPath, content: textOf(read.contents[0]) };
		case "Pending":
			return { state: "Pending", partPath };
		case "TooLarge":
			return undefined;
	}
};

export type OpenFile = (part: DescribedPart) => Promise<Readable>;

/**
 * A message whose text can be read, with its description and the way to read a
 * part, decoded, and HTML without the pictures written into it. Fetches and
 * repairs what storage does not hold. Throws 409 only while a later request can
 * succeed, and 422 once none can, which includes a part that takes more memory
 * than the host has for a text. Reading no part only makes sure that the message
 * is stored.
 *
 * `readFile` gives a part as it is, or undefined when it is over `maxBytes`, and
 * `openFile` gives it piece by piece.
 */
export const openMessageText = async (
	client: BodyClient,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<{
	description: Description;
	read: (
		part: DescribedPart | undefined,
		memoryBytes: number,
	) => Promise<string>;
	readFile: (
		part: DescribedPart,
		maxBytes: number,
	) => Promise<Buffer | undefined>;
	openFile: OpenFile;
}> => {
	const description = await withFetchedBody(
		client,
		accountConfigId,
		accountId,
		await client.message.describe(messageId),
	);
	const [message] = description.message;
	if (!message.bodyStorageKey) throw new MessageTextPendingError(messageId);
	const readPart = async (
		part: DescribedPart | undefined,
		maxBytes: number,
		filter?: PartFilter,
	): Promise<Buffer[] | undefined> => {
		const read = await readParts(
			client,
			accountConfigId,
			accountId,
			message,
			part ? [part.partPath] : [],
			maxBytes,
			filter,
		);
		if (read.state === "Pending") throw new MessageTextPendingError(messageId);
		return read.state === "Ready" ? read.contents : undefined;
	};
	return {
		description,
		read: async (part, memoryBytes) => {
			const contents = await readPart(
				part,
				Math.floor(memoryBytes / BYTE_COST),
				part?.mediaSubtype.toUpperCase() === "HTML"
					? withoutPictures
					: undefined,
			);
			if (!contents) throw tooLargeForHost();
			return textOf(contents[0]);
		},
		readFile: async (part, maxBytes) => (await readPart(part, maxBytes))?.[0],
		openFile: async ({ partPath }) => {
			const file = await openStoredPart(
				client,
				{ accountConfigId, accountId, message, logger },
				partPath,
			).catch(refuseUnreadable);
			if (file.state === "Broken") throw unreadableBody();
			if (file.state === "Pending")
				throw new MessageTextPendingError(messageId);
			return file.content;
		},
	};
};
