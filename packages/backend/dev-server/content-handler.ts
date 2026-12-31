import { gunzipSync } from "node:zlib";
import type { IEnvelopeRepository } from "@remit/data-ports";
import type { OutboxAttachmentService } from "@remit/mailbox-service";
import {
	buildBodyPartKey,
	parseContentStorageKey,
	parseOutboxAttachmentKey,
} from "@remit/storage-service";
import { PARTITION_HEADER } from "../src/partition.js";

// Re-exported for existing same-package consumers (server.ts,
// content-handler.test.ts). The key-shape parser itself lives in
// `@remit/storage-service` next to the `build*Key` functions it
// inverts, so non-backend consumers (e.g. the content-selfheal worker) can
// depend on it without pulling in the rest of `@remit/backend`.
export { parseContentStorageKey };

export interface ContentResult {
	status: number;
	headers: Record<string, string>;
	body: string | Buffer;
}

const UNTYPED = "application/octet-stream";
const MIME = /^[a-z]+\/[a-z0-9!#$&^_.+-]+$/;

const ON_THIS_COMPUTER = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Whether the browser may keep a file until the person signs out. The app saves
 * no file for reading without a connection when this says `no-store`. Over plain
 * http it can't save one anyway, and there a browser also ignores the header with
 * which a sign-out clears what it kept.
 */
const cacheControlAt = (publicOrigin: string): string => {
	const { protocol, hostname } = new URL(publicOrigin);
	return protocol === "https:" || ON_THIS_COMPUTER.test(hostname)
		? "private, no-cache"
		: "no-store";
};

/**
 * The headers of a file that a stranger may have written. The type comes from
 * its sender, so a browser gets it only together with what stops the file from
 * running as a page of Remit. A link saves the file, and a browser that shows it
 * anyway runs no script and gives it an origin of its own. Chrome shows an empty
 * page for a PDF under this policy, so saving is also what makes its link work.
 */
export const contentHeaders = (
	type: string | undefined,
	publicOrigin: string,
): Record<string, string> => {
	const [mime = ""] = (type ?? "").split(";");
	const known = mime.trim().toLowerCase();
	return {
		"Content-Type": MIME.test(known) ? known : UNTYPED,
		"Cache-Control": cacheControlAt(publicOrigin),
		"Content-Disposition": "attachment",
		"Content-Security-Policy":
			"sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'",
		"X-Content-Type-Options": "nosniff",
	};
};

export interface ContentRecords {
	envelope: Pick<IEnvelopeRepository, "listBodyParts">;
	outboxAttachment: Pick<OutboxAttachmentService, "listFor">;
}

/** The type a stored file came with. The storage keeps only its bytes. */
export const recordedType = async (
	{ envelope, outboxAttachment }: ContentRecords,
	storageKey: string,
): Promise<string | undefined> => {
	const attached = parseOutboxAttachmentKey(storageKey);
	if (attached) {
		const files = await outboxAttachment.listFor(
			attached.accountConfigId,
			attached.outboxMessageId,
		);
		return files.find((file) => file.storageKey === storageKey)?.contentType;
	}
	const ids = parseContentStorageKey(storageKey);
	if (!ids) return undefined;
	const { accountConfigId, accountId, messageId } = ids;
	const part = (await envelope.listBodyParts(messageId)).find(
		({ partPath }) =>
			buildBodyPartKey(accountConfigId, accountId, messageId, partPath) ===
			storageKey,
	);
	return part && `${part.mediaType}/${part.mediaSubtype}`;
};

export interface ServeContentDeps {
	/**
	 * Reads the stored bytes, or returns null when the object is genuinely
	 * missing (ENOENT / NoSuchKey). Any other read error must throw so the route
	 * 500s — a permission/infra failure is never masked as a missing body.
	 */
	readObject(fullPath: string): Promise<Buffer | null>;
	recordedType(storageKey: string): Promise<string | undefined>;
	/** Resolves the message's mailbox + uid so the cue can issue one FETCH. */
	lookupMessage(
		messageId: string,
	): Promise<{ mailboxId: string; uid: number } | null>;
	requestBodySync(input: {
		accountId: string;
		mailboxId: string;
		messageId: string;
		uid?: number;
	}): Promise<void>;
}

/**
 * Local stand-in for the CloudFront `/content/*` behavior. Body-fetch outcomes:
 *
 * - Object present → 200 with the (decompressed) bytes, as `contentHeaders` says.
 * - Object missing → 202 + `Retry-After: 1`, and re-arm the SYNC_MESSAGE_BODY
 *   cue for that message so a retry succeeds once the worker stores the body.
 * - Any other read failure throws, so the route 500s loudly.
 */
export const serveContent = async (
	deps: ServeContentDeps,
	args: { fullPath: string; storageKey: string; publicOrigin: string },
): Promise<ContentResult> => {
	const ids = parseContentStorageKey(args.storageKey);
	const owner = ids ?? parseOutboxAttachmentKey(args.storageKey);
	const partition: Record<string, string> = owner
		? { [PARTITION_HEADER]: owner.accountConfigId }
		: {};
	const raw = await deps.readObject(args.fullPath);

	if (raw) {
		// The filesystem/S3 backends gzip every part; decompress here since there
		// is no CloudFront to auto-decode locally.
		const buffer = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
		return {
			status: 200,
			headers: {
				...contentHeaders(
					await deps.recordedType(args.storageKey),
					args.publicOrigin,
				),
				...partition,
			},
			body: buffer,
		};
	}

	if (ids) {
		const message = await deps.lookupMessage(ids.messageId);
		if (message) {
			await deps.requestBodySync({
				accountId: ids.accountId,
				mailboxId: message.mailboxId,
				messageId: ids.messageId,
				uid: message.uid,
			});
		}
	}

	return {
		status: 202,
		headers: { "Retry-After": "1", ...partition },
		body: "body not yet synced",
	};
};
