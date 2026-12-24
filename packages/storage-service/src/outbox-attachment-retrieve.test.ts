import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { createFilesystemStorageService } from "./backends/filesystem.js";
import { createMockStorageService, type StorageService } from "./storage.js";

const OWNER = {
	accountConfigId: "cfg-1",
	accountId: "acc-1",
	outboxMessageId: "ob-1",
};

const readsBackWhatWasStored = async (storage: StorageService) => {
	const content = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
	await storage.storeOutboxAttachment({
		...OWNER,
		outboxAttachmentId: "att-1",
		content,
	});

	assert.deepEqual(
		await storage.retrieveOutboxAttachment(
			OWNER.accountConfigId,
			OWNER.accountId,
			OWNER.outboxMessageId,
			"att-1",
		),
		content,
	);
	assert.equal(
		await storage.retrieveOutboxAttachment(
			OWNER.accountConfigId,
			OWNER.accountId,
			OWNER.outboxMessageId,
			"att-missing",
		),
		null,
	);
};

const streamsWhatWasStored = async (storage: StorageService) => {
	// A file that is a gzip itself has to come back as it is.
	const content = gzipSync(Buffer.alloc(300_000, "the plan "));
	const ids = [
		OWNER.accountConfigId,
		OWNER.accountId,
		OWNER.outboxMessageId,
	] as const;

	const stored = await storage.storeOutboxAttachment({
		...OWNER,
		outboxAttachmentId: "att-1",
		content: {
			stream: Readable.from([content.subarray(0, 9), content.subarray(9)]),
			sizeBytes: content.byteLength,
		},
	});

	assert.equal(stored.sizeBytes, content.byteLength);
	const back = await storage.retrieveOutboxAttachmentStream(...ids, "att-1");
	assert.ok(back);
	assert.deepEqual(await buffer(back), content);
	assert.equal(
		await storage.retrieveOutboxAttachmentStream(...ids, "att-missing"),
		null,
	);
};

describe("a file of a draft, piece by piece", () => {
	it("keeps its bytes on the filesystem backend", async () => {
		const basePath = await mkdtemp(join(tmpdir(), "remit-outbox-stream-"));
		try {
			await streamsWhatWasStored(createFilesystemStorageService(basePath));
		} finally {
			await rm(basePath, { recursive: true, force: true });
		}
	});

	it("keeps its bytes on the mock backend", async () => {
		await streamsWhatWasStored(createMockStorageService());
	});
});

describe("retrieveOutboxAttachment", () => {
	it("reads back the exact bytes on the filesystem backend, and null for none", async () => {
		const basePath = await mkdtemp(join(tmpdir(), "remit-outbox-retrieve-"));
		try {
			await readsBackWhatWasStored(createFilesystemStorageService(basePath));
		} finally {
			await rm(basePath, { recursive: true, force: true });
		}
	});

	it("reads back the exact bytes on the mock backend, and null for none", async () => {
		await readsBackWhatWasStored(createMockStorageService());
	});
});
