import { constants } from "node:buffer";
import type {
	IEnvelopeRepository,
	IMailboxRepository,
	IMessageRepository,
	MessageItem,
} from "@remit/data-ports";
import {
	isEncapsulatedMessage,
	type MessagePart,
	renderablePart,
} from "@remit/data-ports/message-parts";
import {
	buildBodyPartKey,
	isStorageNotFoundError,
	MATERIALIZED_SENTINEL_PART_PATH,
	MATERIALIZED_SENTINEL_V2_PART_PATH,
	type StorageService,
} from "@remit/storage-service";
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

export type MaterializeResult =
	| { ready: true }
	/**
	 * The body object was missing — the caller must not serve the body. `broken`
	 * once the worker has given up on fetching it again.
	 */
	| { ready: false; broken: boolean };

/**
 * Materialize the deferred per-part storage objects for a message before any
 * part is read. Distinguishes the two failure modes the body contract cares
 * about:
 *
 * - Missing storage object (never synced or lost) — re-arm the SYNC_MESSAGE_BODY
 *   cue so the worker (re)stores the body, and report `ready: false`. Not a
 *   500: a retry succeeds once the worker catches up. Once the worker has given
 *   up (`isMessageBodySyncBroken`), nothing is asked for again.
 * - Any other error — rethrow so the request 500s and the bug is observable.
 *   Never swallowed, never "best-effort".
 *
 * No-op (`ready: true`) when the body isn't stored yet (no `bodyStorageKey`) or
 * when the parts were written eagerly.
 */
export const materializeBodyParts = async (
	materializer: BodyPartMaterializer,
	args: {
		accountConfigId: string;
		accountId: string;
		mailboxId: string;
		messageId: string;
		uid?: number;
		bodyStorageKey: string | undefined;
		storage: Pick<StorageService, "bodyPartExists">;
		cue: BodySyncCue;
		logger: MaterializeLogger;
	},
): Promise<MaterializeResult> => {
	const { accountConfigId, accountId, mailboxId, messageId, uid } = args;
	if (!args.bodyStorageKey) return { ready: true };

	try {
		await materializer.ensureBodyPartsStored(
			accountConfigId,
			accountId,
			messageId,
			args.bodyStorageKey,
		);
		return { ready: true };
	} catch (error: unknown) {
		if (!isStorageNotFoundError(error)) throw error;
		if (
			await isMessageBodySyncBroken(
				args.storage,
				accountConfigId,
				accountId,
				messageId,
			)
		) {
			return { ready: false, broken: true };
		}

		args.logger.warn(
			{ messageId, accountId, mailboxId },
			"Body object missing on read; re-arming body-sync cue and signalling retry",
		);
		await args.cue.requestBodySync({ accountId, mailboxId, messageId, uid });
		return { ready: false, broken: false };
	}
};

/**
 * The most text a description carries. A larger one is read from its content
 * URL, which streams it. Building the answer holds four to six times the text,
 * against 128 MB on a Cloudflare host. JSON writes a control character as six
 * bytes, and a Lambda proxy escapes that answer once more, so a byte of text can
 * take seven: at most 5.25 MiB here, which leaves room under Lambda's 6 MB.
 */
export const MAX_DESCRIBED_BODY_BYTES = 768 * 1024;

export type MessageBody =
	| { state: "Ready"; partPath: string; content: string }
	| { state: "Pending"; partPath: string }
	| { state: "None" };

/**
 * The text of the part a client shows, read after `materializeBodyParts`, whose
 * `ready` it takes. A read and nothing else: `Pending` starts no fetch.
 * Undefined when the text is over `MAX_DESCRIBED_BODY_BYTES`; the stored size
 * decides, because the pictures inside a mail are part of its stored HTML and
 * `sizeOctets` leaves them out.
 */
export const readMessageBody = async (
	storage: Pick<StorageService, "retrieveBodyPartWithin">,
	args: {
		accountConfigId: string;
		accountId: string;
		messageId: string;
		ready: boolean;
	},
	parts: readonly (MessagePart & {
		isMultipart: boolean;
		disposition?: string;
	})[],
): Promise<MessageBody | undefined> => {
	const part = renderablePart(parts);
	if (!part) return { state: "None" };
	const { partPath } = part;
	if (!args.ready) return { state: "Pending", partPath };
	const stored = await storage.retrieveBodyPartWithin(
		args.accountConfigId,
		args.accountId,
		args.messageId,
		partPath,
		MAX_DESCRIBED_BODY_BYTES,
	);
	switch (stored.state) {
		case "Missing":
			return { state: "Pending", partPath };
		case "TooLarge":
			return undefined;
		case "Stored":
			// Decodes as a browser decodes the content URL: a byte order mark goes.
			return {
				state: "Ready",
				partPath,
				content: new TextDecoder().decode(stored.content),
			};
	}
};

export type BodyReadMiss = "NotFound" | "Broken" | "Pending";

export interface BodyReadMissDeps {
	message: Pick<IMessageRepository, "get">;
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
 * never enqueues: the describe read path (`materializeBodyParts`) re-arms the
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
	const [mailbox] = await deps.mailbox.get(accountId, [message.mailboxId]);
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
	const sentinel = bodyParts.some(isEncapsulatedMessage)
		? MATERIALIZED_SENTINEL_V2_PART_PATH
		: MATERIALIZED_SENTINEL_PART_PATH;
	if (
		await deps.storage.bodyPartExists(
			accountConfigId,
			accountId,
			messageId,
			sentinel,
		)
	) {
		await deps.storage.deleteKeys([
			buildBodyPartKey(accountConfigId, accountId, messageId, sentinel),
		]);
	}
	return "Pending";
};

export interface StoredPartsDeps extends BodyReadMissDeps {
	storage: Pick<
		StorageService,
		"bodyPartExists" | "deleteKeys" | "retrieveBodyPartWithin"
	>;
	bodySync: BodyPartMaterializer;
	bodySyncQueue: BodySyncCue;
}

export type StoredParts =
	| { state: "Ready"; contents: Buffer[] }
	| { state: "TooLarge" }
	| { state: BodyReadMiss };

/**
 * The stored bytes of some parts of a message, in the order asked for, and none
 * of them when a part is over `maxBytes`. A part that went missing is made again from the stored mail before
 * this answers. A stored mail that went missing is asked for again: `Pending`
 * while the worker may still bring it, `Broken` once it has given up.
 */
export const readStoredParts = async (
	deps: StoredPartsDeps,
	args: {
		accountConfigId: string;
		accountId: string;
		message: Pick<
			MessageItem,
			"messageId" | "mailboxId" | "uid" | "bodyStorageKey"
		>;
		logger: MaterializeLogger;
		/** No part is refused for its size without it. */
		maxBytes?: number;
	},
	partPaths: readonly string[],
): Promise<StoredParts> => {
	const { accountConfigId, accountId, message, logger } = args;
	const { maxBytes = constants.MAX_LENGTH } = args;
	const { messageId, mailboxId, uid, bodyStorageKey } = message;
	if (!bodyStorageKey) return { state: "Pending" };
	const ids = { accountConfigId, accountId, messageId };

	const read = async (): Promise<
		StoredParts | { state: "Missing"; partPath: string }
	> => {
		const materialized = await materializeBodyParts(deps.bodySync, {
			...ids,
			mailboxId,
			uid,
			bodyStorageKey,
			storage: deps.storage,
			cue: deps.bodySyncQueue,
			logger,
		});
		if (!materialized.ready) {
			return { state: materialized.broken ? "Broken" : "Pending" };
		}
		const contents: Buffer[] = [];
		for (const partPath of partPaths) {
			const part = await deps.storage.retrieveBodyPartWithin(
				accountConfigId,
				accountId,
				messageId,
				partPath,
				maxBytes,
			);
			if (part.state === "Missing") return { state: "Missing", partPath };
			if (part.state === "TooLarge") return { state: "TooLarge" };
			contents.push(part.content);
		}
		return { state: "Ready", contents };
	};

	const first = await read();
	if (first.state !== "Missing") return first;
	const miss = await resolveBodyReadMiss(deps, {
		...ids,
		partPath: first.partPath,
	});
	if (miss !== "Pending") return { state: miss };
	const repaired = await read();
	if (repaired.state !== "Missing") return repaired;
	throw new Error(
		`Part ${repaired.partPath} of message ${messageId} is missing right after its parts were stored`,
	);
};
