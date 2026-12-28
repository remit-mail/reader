import { constants } from "node:buffer";
import type { Readable } from "node:stream";
import type {
	BodyPartItem,
	IEnvelopeRepository,
	IMailboxRepository,
	IMessageRepository,
	MessageItem,
} from "@remit/data-ports";
import {
	type BodyPartWithin,
	buildBodyPartKey,
	isStorageNotFoundError,
	MATERIALIZED_SENTINEL_PART_PATH,
	MATERIALIZED_SENTINEL_V4_PART_PATH,
	type StorageService,
} from "@remit/storage-service";
import { materializedSentinelOf } from "./body-part-mapper.js";
import { isMessageBodySyncBroken } from "./body-sync-terminal.js";

/**
 * The slice of `BodySyncService` the read path needs to lazily materialize
 * deferred per-part objects.
 */
export interface BodyPartMaterializer {
	ensureBodyPartsStored(
		accountConfigId: string,
		accountId: string,
		messageId: string,
		bodyStorageKey: string,
	): Promise<unknown>;
}

export interface MaterializeLogger {
	warn(obj: Record<string, unknown>, msg: string): void;
	error(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Re-arms the body-sync cue for one message (the read-path slice of
 * `BodySyncQueueService`).
 */
export interface BodySyncCue {
	requestBodySync(input: {
		accountId: string;
		mailboxId: string;
		messageId: string;
		uid?: number;
	}): Promise<void>;
}

/**
 * A sentinel says every part of the message is stored. Once a part went missing,
 * `ensureBodyPartsStored` would trust it and skip the message forever. These are
 * the two it looks at; `materializedSentinelOf` says which one a message has.
 */
const dropSentinels = (
	storage: Pick<StorageService, "deleteKeys">,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<void> =>
	storage.deleteKeys(
		[MATERIALIZED_SENTINEL_PART_PATH, MATERIALIZED_SENTINEL_V4_PART_PATH].map(
			(sentinel) =>
				buildBodyPartKey(accountConfigId, accountId, messageId, sentinel),
		),
	);

export type BodyReadMiss = "NotFound" | "Broken" | "Pending";

export interface BodyReadMissDeps {
	message: Pick<IMessageRepository, "get" | "placesOf">;
	mailbox: Pick<IMailboxRepository, "get">;
	envelope: Pick<IEnvelopeRepository, "listBodyParts">;
	storage: Pick<StorageService, "bodyPartExists" | "deleteKeys">;
}

export interface BodyReadMissInput {
	accountConfigId: string;
	accountId: string;
	messageId: string;
	partPath: string;
}

/**
 * What a content read that found no object at a part key should answer. It
 * never enqueues: the describe read path (`readStoredParts`) re-arms the
 * body sync, and the client re-describes on every 202.
 *
 * - `NotFound` — the message, its mailbox under `accountId`, or a leaf at
 *   `partPath` does not exist; no retry can produce the object.
 * - `Broken` — the body sync exhausted its retries against a message the
 *   server still holds (`isMessageBodySyncBroken`).
 * - `Pending` — anything else; a retry after the next describe succeeds.
 *
 * A missing leaf under a present `.materialized` sentinel means the sentinel
 * no longer vouches for its parts, and `ensureBodyPartsStored` would skip the
 * message forever. The sentinel is dropped so the next describe materializes
 * the parts again; that delete is the one write here.
 */
export const resolveBodyReadMiss = async (
	deps: BodyReadMissDeps,
	{ accountConfigId, accountId, messageId, partPath }: BodyReadMissInput,
): Promise<BodyReadMiss> => {
	const [message] = await deps.message.get([messageId]);
	if (!message) return "NotFound";
	const [place] = await deps.message.placesOf([messageId]);
	if (!place) return "NotFound";
	const [mailbox] = await deps.mailbox.get(accountId, [place.listedIn]);
	if (!mailbox) return "NotFound";
	if (
		await isMessageBodySyncBroken(
			deps.storage,
			accountConfigId,
			accountId,
			messageId,
		)
	) {
		return "Broken";
	}
	const bodyParts = await deps.envelope.listBodyParts(messageId);
	const leaf = bodyParts.find(
		(part) => part.partPath === partPath && !part.isMultipart,
	);
	if (!leaf) return "NotFound";
	if (!message.bodyStorageKey) return "Pending";
	await dropSentinels(deps.storage, accountConfigId, accountId, messageId);
	return "Pending";
};

export interface StoredPartsDeps {
	storage: Pick<
		StorageService,
		| "bodyPartExists"
		| "deleteKeys"
		| "retrieveBodyPartStream"
		| "retrieveBodyPartWithin"
	>;
	bodySync: BodyPartMaterializer;
	bodySyncQueue: BodySyncCue;
}

type NotStored = { state: "Pending" } | { state: "Broken" };

export type StoredParts =
	| { state: "Ready"; contents: Buffer[] }
	| { state: "TooLarge" }
	| NotStored;

/** What a caller wants of a stored part, passed on piece by piece. */
export type PartFilter = (part: AsyncIterable<Buffer>) => AsyncIterable<Buffer>;

/** The pieces together, or null once they pass `maxBytes`: reading stops there. */
const collectWithin = async (
	pieces: AsyncIterable<Buffer>,
	maxBytes: number,
): Promise<Buffer | null> => {
	const collected: Buffer[] = [];
	let bytes = 0;
	for await (const piece of pieces) {
		bytes += piece.byteLength;
		if (bytes > maxBytes) return null;
		collected.push(piece);
	}
	return Buffer.concat(collected);
};

interface StoredMessage {
	accountConfigId: string;
	accountId: string;
	message: Pick<
		MessageItem,
		"messageId" | "mailboxId" | "uid" | "bodyStorageKey"
	>;
	logger: MaterializeLogger;
}

/**
 * What `readStoredParts` answers for a message that storage holds in full, or
 * undefined when something is missing. It repairs nothing and asks for nothing, so a
 * caller may start it before it knows whether the person may read the message.
 */
export const readPartsAtHand = async (
	storage: Pick<StorageService, "bodyPartExists" | "retrieveBodyPartWithin">,
	{
		accountConfigId,
		accountId,
		messageId,
		bodyParts,
		maxBytes,
	}: {
		accountConfigId: string;
		accountId: string;
		messageId: string;
		bodyParts: readonly BodyPartItem[];
		maxBytes: number;
	},
	partPaths: readonly string[],
): Promise<Exclude<StoredParts, NotStored> | undefined> => {
	const message = [accountConfigId, accountId, messageId] as const;
	const [isStored, ...parts] = await Promise.all([
		storage.bodyPartExists(
			...message,
			materializedSentinelOf(bodyParts).partPath,
		),
		...partPaths.map((partPath) =>
			storage.retrieveBodyPartWithin(...message, partPath, maxBytes),
		),
	]);
	if (!isStored) return undefined;
	const contents: Buffer[] = [];
	for (const part of parts) {
		if (part.state === "Missing") return undefined;
		if (part.state === "TooLarge") return { state: "TooLarge" };
		contents.push(part.content);
	}
	return { state: "Ready", contents };
};

type MissingPart = { state: "Missing"; partPath: string };

/**
 * What `readParts` gives once every part of the message is stored: parts are
 * deferred until a first read, and one that went missing is made again from the
 * stored mail.
 *
 * A stored mail that went missing is asked for again: `Pending` while the worker
 * may still bring it, `Broken` once it has given up. Any other storage error is
 * thrown, so the bug behind it shows.
 */
const onceStored = async <T extends { state: string }>(
	{ storage, bodySync, bodySyncQueue }: StoredPartsDeps,
	{ accountConfigId, accountId, message, logger }: StoredMessage,
	readParts: () => Promise<T | MissingPart>,
): Promise<T | NotStored> => {
	const { messageId, mailboxId, uid, bodyStorageKey } = message;
	if (!bodyStorageKey) return { state: "Pending" };

	const isStoredMailMissing = (): Promise<boolean> =>
		bodySync
			.ensureBodyPartsStored(
				accountConfigId,
				accountId,
				messageId,
				bodyStorageKey,
			)
			.then(
				() => false,
				(error: unknown) => {
					if (isStorageNotFoundError(error)) return true;
					throw error;
				},
			);

	const read = async (): Promise<T | NotStored | MissingPart> => {
		if (await isStoredMailMissing()) {
			// Looked at only here: a mail that is stored can be read, whatever the
			// worker failed at before.
			if (
				await isMessageBodySyncBroken(
					storage,
					accountConfigId,
					accountId,
					messageId,
				)
			) {
				return { state: "Broken" };
			}
			logger.warn(
				{ messageId, accountId, mailboxId },
				"Body object missing on read; re-arming body-sync cue and signalling retry",
			);
			await bodySyncQueue.requestBodySync({
				accountId,
				mailboxId,
				messageId,
				uid,
			});
			return { state: "Pending" };
		}
		return readParts();
	};
	const isMissing = (
		result: T | NotStored | MissingPart,
	): result is MissingPart => result.state === "Missing";

	const first = await read();
	if (!isMissing(first)) return first;
	await dropSentinels(storage, accountConfigId, accountId, messageId);
	const repaired = await read();
	if (!isMissing(repaired)) return repaired;
	throw new Error(
		`Part ${repaired.partPath} of message ${messageId} is missing right after its parts were stored`,
	);
};

/**
 * The stored bytes of some parts of a message, in the order asked for, and none
 * of them when a part is over `maxBytes`. Every part of the message is stored
 * once this is `Ready`, also the ones not asked for.
 */
export const readStoredParts = (
	deps: StoredPartsDeps,
	args: StoredMessage & {
		/** No part is refused for its size without it. */
		maxBytes?: number;
		/** Only what it passes on counts against `maxBytes`. */
		filter?: PartFilter;
	},
	partPaths: readonly string[],
): Promise<StoredParts> => {
	const { storage } = deps;
	const { accountConfigId, accountId, message, filter } = args;
	const { maxBytes = constants.MAX_LENGTH } = args;

	const readPart = async (partPath: string): Promise<BodyPartWithin> => {
		const part = [
			accountConfigId,
			accountId,
			message.messageId,
			partPath,
		] as const;
		if (!filter) return storage.retrieveBodyPartWithin(...part, maxBytes);
		const stored = await storage.retrieveBodyPartStream(...part);
		if (!stored) return { state: "Missing" };
		const content = await collectWithin(filter(stored), maxBytes);
		return content ? { state: "Stored", content } : { state: "TooLarge" };
	};

	return onceStored<StoredParts>(deps, args, async () => {
		const contents: Buffer[] = [];
		for (const partPath of partPaths) {
			const part = await readPart(partPath);
			if (part.state === "Missing") return { state: "Missing", partPath };
			if (part.state === "TooLarge") return { state: "TooLarge" };
			contents.push(part.content);
		}
		return { state: "Ready", contents };
	});
};

/** One stored part of a message, piece by piece. */
export const openStoredPart = (
	deps: StoredPartsDeps,
	args: StoredMessage,
	partPath: string,
): Promise<{ state: "Ready"; content: Readable } | NotStored> =>
	onceStored<{ state: "Ready"; content: Readable }>(deps, args, async () => {
		const content = await deps.storage.retrieveBodyPartStream(
			args.accountConfigId,
			args.accountId,
			args.message.messageId,
			partPath,
		);
		return content
			? { state: "Ready", content }
			: { state: "Missing", partPath };
	});
