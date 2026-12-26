import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline as connect, PassThrough, Readable } from "node:stream";
import { buffer as readAll } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";
import { ContentEncoding, StorageType } from "@remit/domain-enums";
import { buildStorageContentUrl, createContentSigner } from "../content-url.js";
import { gunzipWithin } from "../gunzip-within.js";
import {
	UPLOAD_ROUTE_PREFIX,
	UPLOAD_URL_SIGNING_LABEL,
} from "../outbox-upload-url.js";
import { signStoragePath } from "../signed-path.js";
import type {
	OutboxAttachmentListItem,
	ParsedBody,
	StorageReference,
	StorageService,
	StoredContent,
} from "../storage.js";
import {
	buildBodyPartKey,
	buildDeduplicatedKey,
	buildExportArchiveKey,
	buildExportArchivesPrefix,
	buildMessageBodyKey,
	buildOutboxAttachmentKey,
	buildOutboxAttachmentPrefix,
	buildParsedBodyKey,
	ContentMeter,
	computeChecksum,
	isStorageNotFoundError,
	wholeBodyPart,
} from "../storage.js";

const DIRECTORY_IN_USE = new Set(["ENOENT", "ENOTEMPTY", "EEXIST"]);

/** Where a file is written before it gets its name. No key starts with this, so no listing shows it. */
const PARTIAL_DIRECTORY = ".partial";
/** Longer than any write takes, also one of another process on this storage. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

const keepDirectoryInUse = (error: unknown): void => {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		DIRECTORY_IN_USE.has(error.code)
	) {
		return;
	}
	throw error;
};

interface StoreParams {
	key: string;
	content: StoredContent;
	compress?: boolean;
}

/**
 * Where a minted upload or download URL points, and what signs it. Absent on a
 * process that only reads storage; a mint then fails loud rather than handing
 * out a URL nothing can verify.
 */
export interface FilesystemSignedUrlConfig {
	/** Public origin of the deployment serving the upload and content routes. */
	origin: string;
	signingSecret: string;
}

export const createFilesystemStorageService = (
	basePath: string,
	signedUrls?: FilesystemSignedUrlConfig,
): StorageService => {
	const requireSignedUrls = (): FilesystemSignedUrlConfig => {
		if (!signedUrls) {
			throw new Error(
				"the filesystem storage backend cannot mint a URL without an origin and a signing secret",
			);
		}
		return signedUrls;
	};

	const partialRoot = join(basePath, PARTIAL_DIRECTORY);

	/** Takes what a stop in the middle of a write left behind. */
	const removeAbandoned = async (): Promise<void> => {
		for (const name of await readdir(partialRoot)) {
			const path = join(partialRoot, name);
			const found = await stat(path).catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				throw error;
			});
			if (found && found.mtimeMs < Date.now() - ABANDONED_AFTER_MS) {
				await rm(path, { force: true });
			}
		}
	};

	/**
	 * A file is there whole or not at all, as on S3: two requests can store the
	 * same one at the same moment, while a third reads it.
	 */
	const writeWhole = async (
		fullPath: string,
		write: (partial: string) => Promise<void>,
	): Promise<void> => {
		await mkdir(partialRoot, { recursive: true });
		await removeAbandoned();
		const partial = join(partialRoot, randomUUID());
		try {
			await write(partial);
			await mkdir(dirname(fullPath), { recursive: true });
			await rename(partial, fullPath);
		} finally {
			await rm(partial, { force: true });
		}
	};

	const storeInternal = async (
		params: StoreParams,
	): Promise<StorageReference> => {
		const { key, content, compress = true } = params;
		const contentEncoding = compress
			? ContentEncoding.Gzip
			: ContentEncoding.None;
		const meter = new ContentMeter();

		const fullPath = join(basePath, key);
		let sizeBytes = 0;
		await writeWhole(fullPath, async (partial) => {
			const file = createWriteStream(partial);
			await pipeline(
				Buffer.isBuffer(content) ? Readable.from([content]) : content,
				meter,
				compress ? createGzip() : new PassThrough(),
				file,
			);
			sizeBytes = file.bytesWritten;
		});

		return {
			uri: `file://${fullPath}`,
			storageType: StorageType.Filesystem,
			storageLocation: basePath,
			storageKey: key,
			sizeBytes,
			checksumSha256: meter.checksumSha256(),
			contentEncoding,
		};
	};

	const storeMessageBody: StorageService["storeMessageBody"] = (params) => {
		const { accountConfigId, accountId, messageId, content } = params;
		return storeInternal({
			key: buildMessageBodyKey(accountConfigId, accountId, messageId),
			content,
		});
	};

	const storeBodyPart: StorageService["storeBodyPart"] = (params) => {
		const { accountConfigId, accountId, messageId, partPath, content } = params;
		return storeInternal({
			key: buildBodyPartKey(accountConfigId, accountId, messageId, partPath),
			content,
		});
	};

	const bodyPartExists: StorageService["bodyPartExists"] = (
		accountConfigId,
		accountId,
		messageId,
		partPath,
	) => {
		const key = buildBodyPartKey(
			accountConfigId,
			accountId,
			messageId,
			partPath,
		);
		const fullPath = join(basePath, key);
		return stat(fullPath)
			.then(() => true)
			.catch(() => false);
	};

	const retrieveBodyPartWithin: StorageService["retrieveBodyPartWithin"] =
		async (accountConfigId, accountId, messageId, partPath, maxBytes) => {
			const key = buildBodyPartKey(
				accountConfigId,
				accountId,
				messageId,
				partPath,
			);
			// `end` is inclusive, so the read stops one byte past the limit.
			const buffer = await readAll(
				createReadStream(join(basePath, key), { end: maxBytes }),
			).catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				throw error;
			});
			if (!buffer) return { state: "Missing" };
			if (buffer.byteLength > maxBytes) return { state: "TooLarge" };
			const content =
				buffer[0] === 0x1f && buffer[1] === 0x8b
					? gunzipWithin(buffer, maxBytes)
					: buffer;
			return content ? { state: "Stored", content } : { state: "TooLarge" };
		};

	const streamFile = async (path: string): Promise<Readable> => {
		const file = await open(path);
		const { buffer: start } = await file.read(Buffer.alloc(2), 0, 2, 0);
		const source = file.createReadStream({ start: 0 });
		return start[0] === 0x1f && start[1] === 0x8b
			? connect(source, createGunzip(), () => {})
			: source;
	};

	const streamObject = (key: string): Promise<Readable | null> =>
		streamFile(join(basePath, key)).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});

	const storeOutboxAttachment: StorageService["storeOutboxAttachment"] = (
		params,
	) => {
		const {
			accountConfigId,
			accountId,
			outboxMessageId,
			outboxAttachmentId,
			content,
		} = params;
		return storeInternal({
			key: buildOutboxAttachmentKey(
				accountConfigId,
				accountId,
				outboxMessageId,
				outboxAttachmentId,
			),
			content: Buffer.isBuffer(content) ? content : content.stream,
			compress: false,
		});
	};

	const listOutboxAttachments: StorageService["listOutboxAttachments"] = async (
		accountConfigId,
		accountId,
		outboxMessageId,
	) => {
		const prefix = buildOutboxAttachmentPrefix(
			accountConfigId,
			accountId,
			outboxMessageId,
		);
		const entries = await readdir(join(basePath, prefix)).catch(
			(error: unknown) => {
				if (isStorageNotFoundError(error)) return [];
				throw error;
			},
		);

		const items: OutboxAttachmentListItem[] = [];
		for (const name of entries) {
			const { size } = await stat(join(basePath, prefix, name));
			items.push({
				outboxAttachmentId: name,
				key: `${prefix}${name}`,
				sizeBytes: size,
			});
		}
		return items;
	};

	const namesUnder = async (keyPrefix: string): Promise<string[]> => {
		// A prefix that never held anything has no directory, and that is genuinely
		// nothing to do. A storage root that is not there at all is a different
		// thing entirely — a process that cannot see the volume it is meant to be
		// collecting from — and it must not read as an empty answer. Unmounted, the
		// caller would report everything collected and collect nothing, forever.
		const rootExists = await stat(basePath)
			.then(() => true)
			.catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return false;
				throw error;
			});
		if (!rootExists) {
			throw new Error(
				`storage root ${basePath} does not exist; this process cannot see the storage it was asked to read`,
			);
		}

		const entries = await readdir(join(basePath, keyPrefix), {
			withFileTypes: true,
		}).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return [];
			throw error;
		});
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	};

	const listOutboxDraftsWithAttachments: StorageService["listOutboxDraftsWithAttachments"] =
		(accountConfigId, accountId) =>
			namesUnder(`accounts/${accountConfigId}/${accountId}/outbox/`);

	const deleteOutboxAttachment: StorageService["deleteOutboxAttachment"] =
		async (accountConfigId, accountId, outboxMessageId, outboxAttachmentId) => {
			const prefix = buildOutboxAttachmentPrefix(
				accountConfigId,
				accountId,
				outboxMessageId,
			);
			const entries = await readdir(join(basePath, prefix)).catch(
				(error: unknown) => {
					if (isStorageNotFoundError(error)) return [];
					throw error;
				},
			);
			for (const name of entries) {
				if (name !== outboxAttachmentId) continue;
				await rm(join(basePath, prefix, name), { force: true });
			}
		};

	const statOutboxAttachment: StorageService["statOutboxAttachment"] = async (
		accountConfigId,
		accountId,
		outboxMessageId,
		outboxAttachmentId,
	) => {
		const fullPath = join(
			basePath,
			buildOutboxAttachmentKey(
				accountConfigId,
				accountId,
				outboxMessageId,
				outboxAttachmentId,
			),
		);
		const stats = await stat(fullPath).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});
		return stats ? { sizeBytes: stats.size } : null;
	};

	const retrieveOutboxAttachment: StorageService["retrieveOutboxAttachment"] = (
		accountConfigId,
		accountId,
		outboxMessageId,
		outboxAttachmentId,
	) =>
		readFile(
			join(
				basePath,
				buildOutboxAttachmentKey(
					accountConfigId,
					accountId,
					outboxMessageId,
					outboxAttachmentId,
				),
			),
		).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});

	// Not `streamObject`: a file that is a gzip itself goes out as it is.
	const retrieveOutboxAttachmentStream: StorageService["retrieveOutboxAttachmentStream"] =
		(...ids) =>
			open(join(basePath, buildOutboxAttachmentKey(...ids))).then(
				(file) => file.createReadStream(),
				(error: unknown) => {
					if (isStorageNotFoundError(error)) return null;
					throw error;
				},
			);

	// This backend has no presigned anything, so the URL addresses the
	// deployment's own upload route. Its authority is the same HMAC the read side
	// uses on /content, under the write label, covering the storage key, the
	// expiry and the exact byte count — a URL for one attachment, for a while,
	// for one size.
	const createOutboxAttachmentUploadUrl: StorageService["createOutboxAttachmentUploadUrl"] =
		async (params) => {
			const { origin, signingSecret } = requireSignedUrls();
			const key = buildOutboxAttachmentKey(
				params.accountConfigId,
				params.accountId,
				params.outboxMessageId,
				params.outboxAttachmentId,
			);
			const sig = signStoragePath(
				signingSecret,
				UPLOAD_URL_SIGNING_LABEL,
				key,
				[params.expiresAt, params.sizeBytes],
			);
			const base = origin.replace(/\/+$/, "");
			const query = new URLSearchParams({
				exp: String(params.expiresAt),
				max: String(params.sizeBytes),
				sig,
			});
			return {
				uploadUrl: `${base}${UPLOAD_ROUTE_PREFIX}${key}?${query.toString()}`,
			};
		};

	const deleteOutboxAttachments: StorageService["deleteOutboxAttachments"] =
		async (accountConfigId, accountId, outboxMessageId) => {
			await deletePrefix(
				buildOutboxAttachmentPrefix(
					accountConfigId,
					accountId,
					outboxMessageId,
				),
			);
		};

	const deletePrefix: StorageService["deletePrefix"] = async (prefix) => {
		await rm(join(basePath, prefix), { recursive: true, force: true });
	};

	const deleteKeys: StorageService["deleteKeys"] = async (keys) => {
		const paths = keys.map((key) => join(basePath, key));
		await Promise.all(paths.map((path) => rm(path, { force: true })));
		const directories = [...new Set(paths.map((path) => dirname(path)))].sort(
			(a, b) => b.length - a.length,
		);
		for (const directory of directories) {
			await rmdir(directory).catch(keepDirectoryInUse);
		}
	};

	const storeDeduplicated: StorageService["storeDeduplicated"] = (params) => {
		const { accountConfigId, accountId, content } = params;
		const checksumSha256 = computeChecksum(content);
		return storeInternal({
			key: buildDeduplicatedKey(accountConfigId, accountId, checksumSha256),
			content,
		});
	};

	const storeParsedBody: StorageService["storeParsedBody"] = (params) => {
		const { accountConfigId, accountId, messageId, parsed } = params;
		const content = Buffer.from(JSON.stringify(parsed), "utf8");
		return storeInternal({
			key: buildParsedBodyKey(accountConfigId, accountId, messageId),
			content,
		});
	};

	const retrieveParsedBody: StorageService["retrieveParsedBody"] = async (
		accountConfigId,
		accountId,
		messageId,
	) => {
		const key = buildParsedBodyKey(accountConfigId, accountId, messageId);
		const fullPath = join(basePath, key);

		const buffer = await readFile(fullPath).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});

		if (!buffer) return null;

		const decoded =
			buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer) : buffer;
		return JSON.parse(decoded.toString("utf8")) as ParsedBody;
	};

	// Resolve path from URI, handling both absolute and relative paths
	// Note: URIs like file://.remit/storage/... parse incorrectly - '.remit' becomes hostname
	// We reconstruct the original path by combining hostname + pathname
	const resolvePathFromUri = (uri: string): string => {
		const url = new URL(uri);
		const hostname = url.hostname;
		const pathname = url.pathname;

		// If hostname exists, it was part of a relative path (e.g., file://.remit/... -> hostname='.remit')
		if (hostname) {
			const relativePath = hostname + pathname;
			return resolve(relativePath);
		}

		// Absolute path (file:///absolute/path)
		return pathname;
	};

	const retrieve = async (uri: string): Promise<Buffer> => {
		const fullPath = resolvePathFromUri(uri);

		const buffer = await readFile(fullPath);

		if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
			return gunzipSync(buffer);
		}

		return buffer;
	};

	const exists = async (uri: string): Promise<boolean> => {
		const fullPath = resolvePathFromUri(uri);
		return stat(fullPath)
			.then(() => true)
			.catch(() => false);
	};

	const del = async (uri: string): Promise<void> => {
		const fullPath = resolvePathFromUri(uri);
		await unlink(fullPath);
	};

	return {
		storeMessageBody,
		storeBodyPart,
		bodyPartExists,
		retrieveBodyPart: wholeBodyPart(retrieveBodyPartWithin),
		retrieveBodyPartWithin,
		retrieveBodyPartStream: (accountConfigId, accountId, messageId, partPath) =>
			streamObject(
				buildBodyPartKey(accountConfigId, accountId, messageId, partPath),
			),
		storeOutboxAttachment,
		listOutboxAttachments,
		listOutboxDraftsWithAttachments,
		deleteOutboxAttachments,
		deletePrefix,
		deleteKeys,
		deleteOutboxAttachment,
		statOutboxAttachment,
		retrieveOutboxAttachment,
		retrieveOutboxAttachmentStream,
		createOutboxAttachmentUploadUrl,
		storeDeduplicated,
		storeParsedBody,
		retrieveParsedBody,
		retrieveMessageBody: async (accountConfigId, accountId, messageId) => {
			const key = buildMessageBodyKey(accountConfigId, accountId, messageId);
			const fullPath = join(basePath, key);
			const buffer = await readFile(fullPath).catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				throw error;
			});
			if (!buffer) return null;
			if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
				return gunzipSync(buffer);
			}
			return buffer;
		},
		retrieveMessageBodyStream: (accountConfigId, accountId, messageId) =>
			streamObject(buildMessageBodyKey(accountConfigId, accountId, messageId)),
		retrieve,
		retrieveStream: (uri) => streamFile(resolvePathFromUri(uri)),
		exists,
		delete: del,
		storeExportArchiveStream: async (accountConfigId, archiveId, body) => {
			const key = buildExportArchiveKey(accountConfigId, archiveId);
			const fullPath = join(basePath, key);
			await mkdir(dirname(fullPath), { recursive: true });
			await pipeline(body, createWriteStream(fullPath));
			return key;
		},
		retrieveExportArchiveStream: (accountConfigId, archiveId) =>
			streamFile(
				join(basePath, buildExportArchiveKey(accountConfigId, archiveId)),
			),
		listExportArchives: (accountConfigId) =>
			namesUnder(buildExportArchivesPrefix(accountConfigId)),
		deleteExportArchive: (accountConfigId, archiveId) =>
			rm(join(basePath, buildExportArchiveKey(accountConfigId, archiveId)), {
				force: true,
			}),
		getPresignedDownloadUrl: async (key, expiresInSeconds) => {
			const { origin, signingSecret } = requireSignedUrls();
			return buildStorageContentUrl({
				domain: origin,
				storageKey: key,
				sign: createContentSigner(signingSecret, expiresInSeconds),
			});
		},
	};
};
