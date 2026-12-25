import { pipeline, Readable } from "node:stream";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";
import {
	DeleteObjectCommand,
	DeleteObjectsCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	type PutObjectCommandInput,
	type S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ContentEncoding, StorageType } from "@remit/domain-enums";
import { gunzipWithin } from "../gunzip-within.js";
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
import { parseStorageUri } from "../uri.js";

const STORAGE_DELETE_BATCH_SIZE = 1000;

interface StoreParams {
	key: string;
	content: StoredContent;
	contentType?: string;
}

export const createS3StorageService = (
	client: S3Client,
	bucketName: string,
): StorageService => {
	/** In parts, so it is never held whole. A body that breaks off leaves nothing. */
	const uploadStream = async (
		params: Pick<
			PutObjectCommandInput,
			"Key" | "Body" | "ContentType" | "ContentEncoding"
		>,
	): Promise<void> => {
		const upload = new Upload({
			client,
			params: { Bucket: bucketName, ...params },
		});
		await upload.done().catch(async (error) => {
			await upload.abort().catch(() => {});
			throw error;
		});
	};

	const referenceOf = (
		key: string,
		sizeBytes: number,
		checksumSha256: string,
		contentEncoding: StorageReference["contentEncoding"],
	): StorageReference => ({
		uri: `s3://${bucketName}/${key}`,
		storageType: StorageType.S3,
		storageLocation: bucketName,
		storageKey: key,
		sizeBytes,
		checksumSha256,
		contentEncoding,
	});

	const storeInternal = async ({
		key,
		content,
		contentType,
	}: StoreParams): Promise<StorageReference> => {
		const meter = new ContentMeter();
		const stored = new ContentMeter();
		await uploadStream({
			Key: key,
			Body: pipeline(
				Buffer.isBuffer(content) ? Readable.from([content]) : content,
				meter,
				createGzip(),
				stored,
				() => {},
			),
			ContentType: contentType,
			ContentEncoding: "gzip",
		});
		return referenceOf(
			key,
			stored.bytes,
			meter.checksumSha256(),
			ContentEncoding.Gzip,
		);
	};

	const storeMessageBody: StorageService["storeMessageBody"] = (params) => {
		const { accountConfigId, accountId, messageId, content } = params;
		return storeInternal({
			key: buildMessageBodyKey(accountConfigId, accountId, messageId),
			content,
			contentType: "message/rfc822",
		});
	};

	const storeBodyPart: StorageService["storeBodyPart"] = (params) => {
		const {
			accountConfigId,
			accountId,
			messageId,
			partPath,
			content,
			contentType,
		} = params;
		return storeInternal({
			key: buildBodyPartKey(accountConfigId, accountId, messageId, partPath),
			content,
			contentType,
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
		return client
			.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }))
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

			const response = await client
				.send(new GetObjectCommand({ Bucket: bucketName, Key: key }))
				.catch((error: unknown) => {
					if (isStorageNotFoundError(error)) return null;
					throw error;
				});

			if (!response) return { state: "Missing" };
			if (!response.Body || response.ContentLength === undefined) {
				throw new Error(`No body or size for body part: ${key}`);
			}
			if (response.ContentLength > maxBytes) {
				// The bytes are still on the wire; closing the stream leaves them there.
				(response.Body as Readable).destroy();
				return { state: "TooLarge" };
			}

			const buffer = Buffer.from(await response.Body.transformToByteArray());
			const content =
				response.ContentEncoding === "gzip"
					? gunzipWithin(buffer, maxBytes)
					: buffer;
			return content ? { state: "Stored", content } : { state: "TooLarge" };
		};

	// One request, because the size is known: the bytes leave as they come, and
	// no part of the file waits in memory.
	const storeOutboxAttachment: StorageService["storeOutboxAttachment"] = async (
		params,
	) => {
		const { content } = params;
		const isWhole = Buffer.isBuffer(content);
		const sizeBytes = isWhole ? content.byteLength : content.sizeBytes;
		const key = buildOutboxAttachmentKey(
			params.accountConfigId,
			params.accountId,
			params.outboxMessageId,
			params.outboxAttachmentId,
		);
		const meter = new ContentMeter();
		const broken = new AbortController();
		// `application/octet-stream` rather than the uploader's declared type:
		// the object is only ever read back to build a MIME part, and a stored
		// `text/html` would be a type any future signed-URL read path could be
		// tricked into serving from the content origin.
		const put = new PutObjectCommand({
			Bucket: bucketName,
			Key: key,
			Body: isWhole
				? content
				: pipeline(content.stream, meter, (error) => {
						// The client doesn't notice a body that fails, and would wait for it.
						if (error) broken.abort(error);
					}),
			ContentLength: sizeBytes,
			ContentType: "application/octet-stream",
		});
		await client
			.send(put, { abortSignal: broken.signal })
			.catch((error: unknown) => {
				throw broken.signal.reason ?? error;
			});
		return referenceOf(
			key,
			sizeBytes,
			isWhole ? computeChecksum(content) : meter.checksumSha256(),
			ContentEncoding.None,
		);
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
		const items: OutboxAttachmentListItem[] = [];
		let continuationToken: string | undefined;

		do {
			const response = await client.send(
				new ListObjectsV2Command({
					Bucket: bucketName,
					Prefix: prefix,
					ContinuationToken: continuationToken,
				}),
			);
			for (const object of response.Contents ?? []) {
				if (!object.Key) continue;
				items.push({
					outboxAttachmentId: object.Key.slice(prefix.length),
					key: object.Key,
					sizeBytes: object.Size ?? 0,
				});
			}
			continuationToken = response.IsTruncated
				? response.NextContinuationToken
				: undefined;
		} while (continuationToken);

		return items;
	};

	const namesUnder = async (root: string): Promise<string[]> => {
		const names = new Set<string>();
		let continuationToken: string | undefined;

		// Delimited listing: S3 answers with the directory-like prefixes rather
		// than every object under them, so this stays one call per page of
		// names instead of one per object.
		do {
			const response = await client.send(
				new ListObjectsV2Command({
					Bucket: bucketName,
					Prefix: root,
					Delimiter: "/",
					ContinuationToken: continuationToken,
				}),
			);
			for (const entry of response.CommonPrefixes ?? []) {
				if (!entry.Prefix) continue;
				names.add(entry.Prefix.slice(root.length).replace(/\/$/, ""));
			}
			continuationToken = response.IsTruncated
				? response.NextContinuationToken
				: undefined;
		} while (continuationToken);

		return [...names];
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
			await client.send(
				new DeleteObjectCommand({
					Bucket: bucketName,
					Key: `${prefix}${outboxAttachmentId}`,
				}),
			);
		};

	const statOutboxAttachment: StorageService["statOutboxAttachment"] = async (
		accountConfigId,
		accountId,
		outboxMessageId,
		outboxAttachmentId,
	) => {
		const head = await client
			.send(
				new HeadObjectCommand({
					Bucket: bucketName,
					Key: buildOutboxAttachmentKey(
						accountConfigId,
						accountId,
						outboxMessageId,
						outboxAttachmentId,
					),
				}),
			)
			.catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				// A HEAD on a missing key answers 404 with no NoSuchKey code, so the
				// SDK's NotFound is the same absence.
				if ((error as { name?: string })?.name === "NotFound") return null;
				throw error;
			});
		if (!head) return null;
		return { sizeBytes: head.ContentLength ?? 0 };
	};

	const retrieveOutboxAttachment: StorageService["retrieveOutboxAttachment"] =
		async (accountConfigId, accountId, outboxMessageId, outboxAttachmentId) => {
			const key = buildOutboxAttachmentKey(
				accountConfigId,
				accountId,
				outboxMessageId,
				outboxAttachmentId,
			);
			const response = await client
				.send(new GetObjectCommand({ Bucket: bucketName, Key: key }))
				.catch((error: unknown) => {
					if (isStorageNotFoundError(error)) return null;
					throw error;
				});
			if (!response) return null;
			if (!response.Body) {
				throw new Error(`Empty response body for outbox attachment: ${key}`);
			}
			const bytes = await response.Body.transformToByteArray();
			return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		};

	// The browser PUTs straight to the bucket and these bytes never touch the
	// API. `ContentLength` on the command hoists `content-length` into
	// X-Amz-SignedHeaders, so S3 recomputes the signature over the length it was
	// sent: a request declaring any other size fails the signature check, and a
	// PUT is read for exactly that many bytes. The size is bound by S3 itself,
	// not by anything downstream trusting the client.
	const createOutboxAttachmentUploadUrl: StorageService["createOutboxAttachmentUploadUrl"] =
		async (params) => {
			const expiresIn = Math.max(
				1,
				params.expiresAt - Math.floor(Date.now() / 1000),
			);
			const uploadUrl = await getSignedUrl(
				client,
				new PutObjectCommand({
					Bucket: bucketName,
					Key: buildOutboxAttachmentKey(
						params.accountConfigId,
						params.accountId,
						params.outboxMessageId,
						params.outboxAttachmentId,
					),
					ContentLength: params.sizeBytes,
				}),
				{ expiresIn },
			);
			return { uploadUrl };
		};

	const deletePrefix: StorageService["deletePrefix"] = async (prefix) => {
		let continuationToken: string | undefined;

		do {
			const response = await client.send(
				new ListObjectsV2Command({
					Bucket: bucketName,
					Prefix: prefix,
					ContinuationToken: continuationToken,
				}),
			);
			const keys = (response.Contents ?? [])
				.map((object) => object.Key)
				.filter((key): key is string => typeof key === "string");

			if (keys.length > 0) {
				await client.send(
					new DeleteObjectsCommand({
						Bucket: bucketName,
						Delete: { Objects: keys.map((Key) => ({ Key })) },
					}),
				);
			}

			continuationToken = response.IsTruncated
				? response.NextContinuationToken
				: undefined;
		} while (continuationToken);
	};

	const deleteKeys: StorageService["deleteKeys"] = async (keys) => {
		for (
			let start = 0;
			start < keys.length;
			start += STORAGE_DELETE_BATCH_SIZE
		) {
			const batch = keys.slice(start, start + STORAGE_DELETE_BATCH_SIZE);
			const response = await client.send(
				new DeleteObjectsCommand({
					Bucket: bucketName,
					Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
				}),
			);
			const failed = response.Errors ?? [];
			if (failed.length > 0) {
				throw new Error(
					`S3 refused to delete ${failed.length} of ${batch.length} objects, first ${failed[0].Key}: ${failed[0].Code} ${failed[0].Message}`,
				);
			}
		}
	};

	const deleteOutboxAttachments: StorageService["deleteOutboxAttachments"] = (
		accountConfigId,
		accountId,
		outboxMessageId,
	) =>
		deletePrefix(
			buildOutboxAttachmentPrefix(accountConfigId, accountId, outboxMessageId),
		);

	const storeDeduplicated: StorageService["storeDeduplicated"] = (params) => {
		const { accountConfigId, accountId, content, contentType } = params;
		const checksumSha256 = computeChecksum(content);
		return storeInternal({
			key: buildDeduplicatedKey(accountConfigId, accountId, checksumSha256),
			content,
			contentType,
		});
	};

	const storeParsedBody: StorageService["storeParsedBody"] = (params) => {
		const { accountConfigId, accountId, messageId, parsed } = params;
		const content = Buffer.from(JSON.stringify(parsed), "utf8");
		return storeInternal({
			key: buildParsedBodyKey(accountConfigId, accountId, messageId),
			content,
			contentType: "application/json",
		});
	};

	const retrieveParsedBody: StorageService["retrieveParsedBody"] = async (
		accountConfigId,
		accountId,
		messageId,
	) => {
		const key = buildParsedBodyKey(accountConfigId, accountId, messageId);

		const response = await client
			.send(new GetObjectCommand({ Bucket: bucketName, Key: key }))
			.catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				throw error;
			});

		if (!response) return null;
		if (!response.Body) {
			throw new Error(`Empty response body for parsed body: ${key}`);
		}

		const body = await response.Body.transformToByteArray();
		const buffer = Buffer.from(body);
		const decoded =
			response.ContentEncoding === "gzip" ? gunzipSync(buffer) : buffer;
		return JSON.parse(decoded.toString("utf8")) as ParsedBody;
	};

	const retrieve = async (uri: string): Promise<Buffer> => {
		const { storageKey } = parseStorageUri(uri);

		const response = await client.send(
			new GetObjectCommand({
				Bucket: bucketName,
				Key: storageKey,
			}),
		);

		if (!response.Body) {
			throw new Error(`Empty response body for: ${uri}`);
		}

		const body = await response.Body.transformToByteArray();
		const buffer = Buffer.from(body);

		if (response.ContentEncoding === "gzip") {
			return gunzipSync(buffer);
		}

		return buffer;
	};

	const retrieveMessageBody: StorageService["retrieveMessageBody"] = async (
		accountConfigId,
		accountId,
		messageId,
	) => {
		const key = buildMessageBodyKey(accountConfigId, accountId, messageId);

		const response = await client
			.send(new GetObjectCommand({ Bucket: bucketName, Key: key }))
			.catch((error: unknown) => {
				if (isStorageNotFoundError(error)) return null;
				throw error;
			});

		if (!response) return null;
		if (!response.Body) {
			throw new Error(`Empty response body for message body: ${key}`);
		}

		const body = await response.Body.transformToByteArray();
		const buffer = Buffer.from(body);
		return response.ContentEncoding === "gzip" ? gunzipSync(buffer) : buffer;
	};

	const streamExisting = async (key: string): Promise<Readable> => {
		const response = await client.send(
			new GetObjectCommand({ Bucket: bucketName, Key: key }),
		);

		if (!response.Body) throw new Error(`Empty response body for ${key}`);

		const source = response.Body as Readable;
		if (response.ContentEncoding === "gzip") {
			// Not `pipe`, which passes on neither a failed read nor a cancel:
			// here either one ends both streams.
			return pipeline(source, createGunzip(), () => {});
		}
		return source;
	};

	const streamObject = (key: string): Promise<Readable | null> =>
		streamExisting(key).catch((error: unknown) => {
			if (isStorageNotFoundError(error)) return null;
			throw error;
		});

	const retrieveMessageBodyStream: StorageService["retrieveMessageBodyStream"] =
		(accountConfigId, accountId, messageId) =>
			streamObject(buildMessageBodyKey(accountConfigId, accountId, messageId));

	const retrieveOutboxAttachmentStream: StorageService["retrieveOutboxAttachmentStream"] =
		(...ids) => streamObject(buildOutboxAttachmentKey(...ids));

	const retrieveBodyPartStream: StorageService["retrieveBodyPartStream"] = (
		accountConfigId,
		accountId,
		messageId,
		partPath,
	) =>
		streamObject(
			buildBodyPartKey(accountConfigId, accountId, messageId, partPath),
		);

	const exists = async (uri: string): Promise<boolean> => {
		const { storageKey } = parseStorageUri(uri);

		return client
			.send(
				new HeadObjectCommand({
					Bucket: bucketName,
					Key: storageKey,
				}),
			)
			.then(() => true)
			.catch(() => false);
	};

	const del = async (uri: string): Promise<void> => {
		const { storageKey } = parseStorageUri(uri);

		await client.send(
			new DeleteObjectCommand({
				Bucket: bucketName,
				Key: storageKey,
			}),
		);
	};

	const storeExportArchiveStream = async (
		accountConfigId: string,
		archiveId: string,
		body: Readable,
	): Promise<string> => {
		const key = buildExportArchiveKey(accountConfigId, archiveId);
		await uploadStream({
			Key: key,
			Body: body,
			ContentType: "application/zip",
		});
		return key;
	};

	const deleteExportArchive = async (
		accountConfigId: string,
		archiveId: string,
	): Promise<void> => {
		await client.send(
			new DeleteObjectCommand({
				Bucket: bucketName,
				Key: buildExportArchiveKey(accountConfigId, archiveId),
			}),
		);
	};

	const getPresignedDownloadUrl = (
		key: string,
		expiresInSeconds: number,
	): Promise<string> =>
		getSignedUrl(
			client,
			new GetObjectCommand({ Bucket: bucketName, Key: key }),
			{ expiresIn: expiresInSeconds },
		);

	return {
		storeMessageBody,
		storeBodyPart,
		bodyPartExists,
		retrieveBodyPart: wholeBodyPart(retrieveBodyPartWithin),
		retrieveBodyPartWithin,
		retrieveBodyPartStream,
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
		retrieveMessageBody,
		retrieveMessageBodyStream,
		retrieve,
		retrieveStream: (uri) => streamExisting(parseStorageUri(uri).storageKey),
		exists,
		delete: del,
		storeExportArchiveStream,
		retrieveExportArchiveStream: (accountConfigId, archiveId) =>
			streamExisting(buildExportArchiveKey(accountConfigId, archiveId)),
		listExportArchives: (accountConfigId) =>
			namesUnder(buildExportArchivesPrefix(accountConfigId)),
		deleteExportArchive,
		getPresignedDownloadUrl,
	};
};
