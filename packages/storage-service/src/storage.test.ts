import assert from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, test } from "node:test";
import { ContentEncoding, StorageType } from "@remit/domain-enums";
import { createFilesystemStorageService } from "./backends/filesystem.js";
import {
	buildBodyPartKey,
	buildDeduplicatedKey,
	buildMessageBodyKey,
	buildOutboxAttachmentKey,
	buildOutboxAttachmentPrefix,
	buildParsedBodyKey,
	computeChecksum,
	createMockStorageService,
	isStorageNotFoundError,
	parseContentStorageKey,
} from "./storage.js";
import { buildStorageUri, parseStorageUri } from "./uri.js";

describe("parseStorageUri", () => {
	test("parses S3 URIs", () => {
		const result = parseStorageUri("s3://my-bucket/path/to/object");
		assert.strictEqual(result.storageType, StorageType.S3);
		assert.strictEqual(result.storageLocation, "my-bucket");
		assert.strictEqual(result.storageKey, "path/to/object");
	});

	test("parses file URIs", () => {
		const result = parseStorageUri("file:///var/data/remit/path/to/file");
		assert.strictEqual(result.storageType, StorageType.Filesystem);
		assert.strictEqual(result.storageKey, "/var/data/remit/path/to/file");
	});

	test("throws for unsupported schemes", () => {
		assert.throws(
			() => parseStorageUri("http://example.com/file"),
			/Unsupported storage URI scheme/,
		);
	});
});

describe("buildStorageUri", () => {
	test("builds S3 URIs", () => {
		const uri = buildStorageUri(StorageType.S3, "my-bucket", "path/to/object");
		assert.strictEqual(uri, "s3://my-bucket/path/to/object");
	});

	test("builds file URIs", () => {
		const uri = buildStorageUri(
			StorageType.Filesystem,
			"/var/data",
			"path/to/file",
		);
		assert.strictEqual(uri, "file:///var/data/path/to/file");
	});
});

describe("path builders", () => {
	test("buildMessageBodyKey nests accountId under accountConfigId for tenant-scoped CloudFront caching", () => {
		const key = buildMessageBodyKey("cfg1", "acc123", "msg456");
		assert.strictEqual(key, "accounts/cfg1/acc123/messages/msg456/body.eml");
	});

	test("buildBodyPartKey nests accountId under accountConfigId", () => {
		const key = buildBodyPartKey("cfg1", "acc123", "msg456", "1.2");
		assert.strictEqual(key, "accounts/cfg1/acc123/messages/msg456/parts/1.2");
	});

	test("buildDeduplicatedKey nests accountId under accountConfigId", () => {
		const hash = "abcdef1234567890";
		const key = buildDeduplicatedKey("cfg1", "acc123", hash);
		assert.strictEqual(key, "accounts/cfg1/acc123/dedup/ab/abcdef1234567890");
	});

	test("buildParsedBodyKey nests accountId under accountConfigId", () => {
		const key = buildParsedBodyKey("cfg1", "acc123", "msg456");
		assert.strictEqual(
			key,
			"accounts/cfg1/acc123/messages/msg456/parsed.json.gz",
		);
	});

	test("buildOutboxAttachmentKey hangs the file off its own draft, under the same tenant prefix", () => {
		const key = buildOutboxAttachmentKey("cfg1", "acc123", "draft9", "att7");
		assert.strictEqual(
			key,
			"accounts/cfg1/acc123/outbox/draft9/attachments/att7",
		);
		assert.ok(
			key.startsWith(buildOutboxAttachmentPrefix("cfg1", "acc123", "draft9")),
		);
	});

	test("parseContentStorageKey does not recognise an outbox attachment key", () => {
		assert.strictEqual(
			parseContentStorageKey(
				buildOutboxAttachmentKey("cfg1", "acc123", "draft9", "att7"),
			),
			null,
		);
	});

	test("computeChecksum returns SHA-256 hex", () => {
		const content = Buffer.from("test content");
		const expected = createHash("sha256").update(content).digest("hex");
		assert.strictEqual(computeChecksum(content), expected);
	});

	test("path order is accountConfigId before accountId so /content/accounts/{configId}/* matches at the edge", () => {
		const key = buildMessageBodyKey("CFG", "ACC", "MSG");
		const segments = key.split("/");
		assert.strictEqual(segments[0], "accounts");
		assert.strictEqual(segments[1], "CFG");
		assert.strictEqual(segments[2], "ACC");
	});
});

describe("parseContentStorageKey", () => {
	test("parses accountConfigId/accountId/messageId out of a body key", () => {
		const key = buildMessageBodyKey("cfg1", "acc123", "msg456");
		assert.deepEqual(parseContentStorageKey(key), {
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
		});
	});

	test("parses a part key the same way as a body key", () => {
		const key = buildBodyPartKey("cfg1", "acc123", "msg456", "1.2");
		assert.deepEqual(parseContentStorageKey(key), {
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
		});
	});

	test("returns null for a key that doesn't match the accounts/.../messages/... layout", () => {
		assert.strictEqual(parseContentStorageKey("nope/whatever"), null);
	});
});

describe("isStorageNotFoundError", () => {
	test("matches S3 NoSuchKey via name", () => {
		assert.equal(
			isStorageNotFoundError(
				Object.assign(new Error("missing"), { name: "NoSuchKey" }),
			),
			true,
		);
	});

	test("matches S3 NoSuchKey via Code", () => {
		assert.equal(
			isStorageNotFoundError({ Code: "NoSuchKey", message: "missing" }),
			true,
		);
	});

	test("matches filesystem ENOENT", () => {
		assert.equal(
			isStorageNotFoundError(
				Object.assign(new Error("nope"), { code: "ENOENT" }),
			),
			true,
		);
	});

	test("does not match generic errors", () => {
		assert.equal(isStorageNotFoundError(new Error("boom")), false);
		assert.equal(isStorageNotFoundError(null), false);
		assert.equal(isStorageNotFoundError("oops"), false);
	});
});

describe("createMockStorageService", () => {
	test("storeMessageBody stores and retrieves content with nested accountConfigId/accountId path", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("Hello, world!");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			content,
		});

		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg456/body.eml",
		);
		assert.strictEqual(ref.sizeBytes, content.length);
		assert.strictEqual(ref.contentEncoding, ContentEncoding.None);

		const retrieved = await storage.retrieve(ref.uri);
		assert.deepStrictEqual(retrieved, content);
	});

	test("storeBodyPart stores with part path", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("attachment content");

		const ref = await storage.storeBodyPart({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			partPath: "1.2",
			content,
		});

		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg456/parts/1.2",
		);

		const retrieved = await storage.retrieve(ref.uri);
		assert.deepStrictEqual(retrieved, content);
	});

	test("storeDeduplicated uses content hash", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("deduplicate me");
		const hash = computeChecksum(content);

		const ref = await storage.storeDeduplicated({
			accountConfigId: "cfg1",
			accountId: "acc123",
			content,
		});

		assert.strictEqual(
			ref.storageKey,
			`accounts/cfg1/acc123/dedup/${hash.slice(0, 2)}/${hash}`,
		);
		assert.strictEqual(ref.checksumSha256, hash);
	});

	test("checks existence", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("test");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			content,
		});

		assert.strictEqual(await storage.exists(ref.uri), true);
		assert.strictEqual(await storage.exists("mock://does-not-exist"), false);
	});

	test("deletes content", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("to delete");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			content,
		});
		assert.strictEqual(await storage.exists(ref.uri), true);

		await storage.delete(ref.uri);
		assert.strictEqual(await storage.exists(ref.uri), false);
	});

	test("storeParsedBody / retrieveParsedBody round-trip", async () => {
		const storage = createMockStorageService();
		const parsed = {
			text: "hello",
			html: "<p>hello</p>",
			attachments: [
				{
					filename: "a.pdf",
					contentType: "application/pdf",
					contentDisposition: "attachment",
					contentId: null,
					size: 1234,
				},
			],
		};

		const ref = await storage.storeParsedBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			parsed,
		});

		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg456/parsed.json.gz",
		);

		const retrieved = await storage.retrieveParsedBody(
			"cfg1",
			"acc123",
			"msg456",
		);
		assert.deepStrictEqual(retrieved, parsed);
	});

	test("retrieveParsedBody returns null on miss", async () => {
		const storage = createMockStorageService();
		const result = await storage.retrieveParsedBody("cfg1", "acc123", "nope");
		assert.strictEqual(result, null);
	});

	test("retrieveBodyPart round-trips stored content and returns null on miss", async () => {
		const storage = createMockStorageService();
		const content = Buffer.from("attachment bytes");

		await storage.storeBodyPart({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			partPath: "1.2",
			content,
		});

		const retrieved = await storage.retrieveBodyPart(
			"cfg1",
			"acc123",
			"msg456",
			"1.2",
		);
		assert.deepStrictEqual(retrieved, content);

		const miss = await storage.retrieveBodyPart(
			"cfg1",
			"acc123",
			"msg456",
			"9",
		);
		assert.strictEqual(miss, null);
	});
});

describe("createFilesystemStorageService", () => {
	const testBasePath = join(tmpdir(), `remit-storage-test-${Date.now()}`);

	test("storeMessageBody stores and retrieves content", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("Filesystem test content");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			content,
		});

		assert.strictEqual(ref.storageType, StorageType.Filesystem);
		assert.strictEqual(ref.storageLocation, testBasePath);
		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg456/body.eml",
		);
		assert.ok(ref.uri.startsWith("file://"));

		const retrieved = await storage.retrieve(ref.uri);
		assert.deepStrictEqual(retrieved, content);
	});

	test("storeBodyPart stores with part path", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("attachment content");

		const ref = await storage.storeBodyPart({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg456",
			partPath: "1.2",
			content,
		});

		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg456/parts/1.2",
		);

		const retrieved = await storage.retrieve(ref.uri);
		assert.deepStrictEqual(retrieved, content);
	});

	test("storeDeduplicated uses content hash", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("dedupe fs content");
		const hash = computeChecksum(content);

		const ref = await storage.storeDeduplicated({
			accountConfigId: "cfg1",
			accountId: "acc123",
			content,
		});

		assert.strictEqual(
			ref.storageKey,
			`accounts/cfg1/acc123/dedup/${hash.slice(0, 2)}/${hash}`,
		);
		assert.strictEqual(ref.checksumSha256, hash);

		const retrieved = await storage.retrieve(ref.uri);
		assert.deepStrictEqual(retrieved, content);
	});

	test("checks existence", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("exists test");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg789",
			content,
		});

		assert.strictEqual(await storage.exists(ref.uri), true);
		assert.strictEqual(await storage.exists("file:///nonexistent/path"), false);
	});

	test("deletes content", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("to be deleted");

		const ref = await storage.storeMessageBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg-delete",
			content,
		});
		assert.strictEqual(await storage.exists(ref.uri), true);

		await storage.delete(ref.uri);
		assert.strictEqual(await storage.exists(ref.uri), false);
	});

	test("storeParsedBody / retrieveParsedBody round-trip with gzip", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const parsed = {
			text: "hello fs",
			html: "<p>hello fs</p>",
			attachments: [],
		};

		const ref = await storage.storeParsedBody({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg-parsed",
			parsed,
		});

		assert.strictEqual(
			ref.storageKey,
			"accounts/cfg1/acc123/messages/msg-parsed/parsed.json.gz",
		);

		const retrieved = await storage.retrieveParsedBody(
			"cfg1",
			"acc123",
			"msg-parsed",
		);
		assert.deepStrictEqual(retrieved, parsed);
	});

	test("retrieveParsedBody returns null on miss (ENOENT)", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const result = await storage.retrieveParsedBody(
			"cfg1",
			"acc123",
			"missing",
		);
		assert.strictEqual(result, null);
	});

	test("retrieveBodyPart round-trips gzipped content and returns null on miss (ENOENT)", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const content = Buffer.from("fs attachment bytes");

		await storage.storeBodyPart({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg-part-fs",
			partPath: "1.2",
			content,
		});

		const retrieved = await storage.retrieveBodyPart(
			"cfg1",
			"acc123",
			"msg-part-fs",
			"1.2",
		);
		assert.deepStrictEqual(retrieved, content);

		const miss = await storage.retrieveBodyPart(
			"cfg1",
			"acc123",
			"msg-part-fs",
			"nope",
		);
		assert.strictEqual(miss, null);
	});

	test("retrieveBodyPartWithin refuses a part over the limit, compressed or not", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const contents = {
			"1": Buffer.alloc(4096, 0x61),
			"2": Buffer.alloc(4097, 0x61),
			"3": randomBytes(8192),
		};
		for (const [partPath, content] of Object.entries(contents)) {
			await storage.storeBodyPart({
				accountConfigId: "cfg1",
				accountId: "acc123",
				messageId: "msg-within-fs",
				partPath,
				content,
			});
		}
		const read = (partPath: string) =>
			storage.retrieveBodyPartWithin(
				"cfg1",
				"acc123",
				"msg-within-fs",
				partPath,
				4096,
			);

		assert.deepStrictEqual(await read("1"), {
			state: "Stored",
			content: contents["1"],
		});
		assert.deepStrictEqual(await read("2"), { state: "TooLarge" });
		assert.deepStrictEqual(await read("3"), { state: "TooLarge" });
		assert.deepStrictEqual(await read("nope"), { state: "Missing" });
	});

	test("retrieveBodyPartStream gives the content of a part, compressed or not", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const ids = ["cfg1", "acc123", "msg-stream-fs"] as const;
		const [accountConfigId, accountId, messageId] = ids;
		const content = randomBytes(200_000);
		await storage.storeBodyPart({
			accountConfigId,
			accountId,
			messageId,
			partPath: "1",
			content,
		});
		await writeFile(join(testBasePath, buildBodyPartKey(...ids, "2")), content);

		for (const partPath of ["1", "2"]) {
			const stream = await storage.retrieveBodyPartStream(...ids, partPath);
			assert.ok(stream);
			assert.deepStrictEqual(await buffer(stream), content);
		}
		assert.strictEqual(
			await storage.retrieveBodyPartStream(...ids, "nope"),
			null,
		);
	});

	test("storeOutboxAttachment writes the bytes uncompressed so the size on disk is the size the cap counts", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		// Highly compressible: gzip would make the stored size disagree with the
		// decoded size the per-message cap is expressed in.
		const content = Buffer.alloc(4096, 0x61);

		const ref = await storage.storeOutboxAttachment({
			accountConfigId: "cfg1",
			accountId: "acc123",
			outboxMessageId: "draft1",
			outboxAttachmentId: "att1",
			content,
		});

		assert.strictEqual(ref.contentEncoding, ContentEncoding.None);
		assert.strictEqual(ref.sizeBytes, content.length);
		assert.strictEqual(ref.checksumSha256, computeChecksum(content));
		assert.deepStrictEqual(await storage.retrieve(ref.uri), content);

		const [item] = await storage.listOutboxAttachments(
			"cfg1",
			"acc123",
			"draft1",
		);
		assert.strictEqual(item.sizeBytes, content.length);
	});

	test("storeOutboxAttachment never shows half a file while it is stored again", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		const ids = ["cfg1", "acc123", "draft-again", "att1"] as const;
		const store = () =>
			storage.storeOutboxAttachment({
				accountConfigId: ids[0],
				accountId: ids[1],
				outboxMessageId: ids[2],
				outboxAttachmentId: ids[3],
				content: Buffer.alloc(8 * 1024 * 1024, 0x61),
			});
		await store();

		let storing = true;
		const again = store().finally(() => {
			storing = false;
		});
		const seen = new Set<string>();
		while (storing) {
			const listed = await storage.listOutboxAttachments(
				ids[0],
				ids[1],
				ids[2],
			);
			for (const { outboxAttachmentId, sizeBytes } of listed) {
				seen.add(`${outboxAttachmentId} ${sizeBytes}`);
			}
		}
		await again;

		assert.deepStrictEqual([...seen], [`att1 ${8 * 1024 * 1024}`]);
	});

	test("a write removes what an earlier process left half written, and no write that is going on", async () => {
		const root = join(testBasePath, "after-a-stop");
		const partials = join(root, ".partial");
		await mkdir(partials, { recursive: true });
		await writeFile(join(partials, "old"), "half");
		await writeFile(join(partials, "going-on"), "half");
		const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await utimes(join(partials, "old"), longAgo, longAgo);

		await createFilesystemStorageService(root).storeBodyPart({
			accountConfigId: "cfg1",
			accountId: "acc123",
			messageId: "msg1",
			partPath: "1",
			content: Buffer.from("whole"),
		});

		assert.deepStrictEqual(await readdir(partials), ["going-on"]);
	});

	test("listOutboxAttachments returns only the named draft, and every object in it", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		for (const id of ["a", "b", "c"]) {
			await storage.storeOutboxAttachment({
				accountConfigId: "cfg1",
				accountId: "acc123",
				outboxMessageId: "draft-many",
				outboxAttachmentId: id,
				content: Buffer.from(`file-${id}`),
			});
		}
		await storage.storeOutboxAttachment({
			accountConfigId: "cfg1",
			accountId: "acc123",
			outboxMessageId: "draft-other",
			outboxAttachmentId: "d",
			content: Buffer.from("elsewhere"),
		});

		const all = await storage.listOutboxAttachments(
			"cfg1",
			"acc123",
			"draft-many",
		);
		assert.deepStrictEqual(all.map((item) => item.outboxAttachmentId).sort(), [
			"a",
			"b",
			"c",
		]);
	});

	test("listOutboxAttachments returns an empty array for a draft that has none", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		assert.deepStrictEqual(
			await storage.listOutboxAttachments("cfg1", "acc123", "draft-empty"),
			[],
		);
	});

	test("deleting a draft's attachments empties the prefix and the ledger with it", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		await storage.storeOutboxAttachment({
			accountConfigId: "cfg1",
			accountId: "acc123",
			outboxMessageId: "draft-gone",
			outboxAttachmentId: "att1",
			content: Buffer.alloc(4),
		});
		await storage.deleteOutboxAttachments("cfg1", "acc123", "draft-gone");

		assert.deepStrictEqual(
			await storage.listOutboxAttachments("cfg1", "acc123", "draft-gone"),
			[],
		);
	});

	test("listOutboxDraftsWithAttachments finds prefixes whose row may be long gone", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		for (const draft of ["draft-x", "draft-y"]) {
			await storage.storeOutboxAttachment({
				accountConfigId: "cfg-sweep",
				accountId: "acc-sweep",
				outboxMessageId: draft,
				outboxAttachmentId: "att1",
				content: Buffer.alloc(4),
			});
		}

		assert.deepStrictEqual(
			(
				await storage.listOutboxDraftsWithAttachments("cfg-sweep", "acc-sweep")
			).sort(),
			["draft-x", "draft-y"],
		);
	});

	test("listExportArchives names every archive of one config", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		for (const [config, archive] of [
			["cfg-copies", "copy1"],
			["cfg-copies", "copy1-lists/contents-0"],
			["cfg-other", "copy2"],
		]) {
			await storage.storeExportArchiveStream(
				config,
				archive,
				Readable.from([Buffer.alloc(4)]),
			);
		}

		assert.deepStrictEqual(
			(await storage.listExportArchives("cfg-copies")).sort(),
			["copy1", "copy1-lists"],
		);
		assert.deepStrictEqual(await storage.listExportArchives("cfg-none"), []);
	});

	test("deleting attachments on a draft that never had any is quiet", async () => {
		const storage = createFilesystemStorageService(testBasePath);
		await storage.deleteOutboxAttachments("cfg1", "acc123", "draft-never");
		await storage.deleteOutboxAttachment(
			"cfg1",
			"acc123",
			"draft-never",
			"att1",
		);
	});

	test("cleanup test directory", async () => {
		await rm(testBasePath, { recursive: true, force: true });
	});
});

describe("a mail stored piece by piece", () => {
	const ids = { accountConfigId: "cfg", accountId: "acc", messageId: "msg" };
	const mail = randomBytes(300_000);

	function* pieces(until = mail.length): Generator<Buffer> {
		for (let at = 0; at < until; at += 65_536) {
			yield mail.subarray(at, Math.min(at + 65_536, until));
		}
		if (until < mail.length) throw new Error("the rest did not come");
	}

	for (const [name, open] of Object.entries({
		"file system": createFilesystemStorageService,
		mock: () => createMockStorageService(),
	})) {
		test(`the ${name} store gives back what came, as it does for a whole one`, async (t) => {
			const root = join(tmpdir(), `mail-${randomBytes(8).toString("hex")}`);
			t.after(() => rm(root, { recursive: true, force: true }));
			const storage = open(root);
			const whole = await storage.storeMessageBody({ ...ids, content: mail });

			const ref = await storage.storeMessageBody({
				...ids,
				content: Readable.from(pieces()),
			});

			assert.deepEqual(ref, { ...whole, sizeBytes: ref.sizeBytes });
			const read = await buffer(await storage.retrieveStream(ref.uri));
			assert.ok(read.equals(mail));
		});

		test(`the ${name} store keeps nothing of a mail that breaks off, and the next try ends right`, async (t) => {
			const root = join(tmpdir(), `mail-${randomBytes(8).toString("hex")}`);
			t.after(() => rm(root, { recursive: true, force: true }));
			const storage = open(root);
			const store = (content: Readable) =>
				storage.storeMessageBody({ ...ids, content });
			const { uri } = await store(Readable.from(pieces()));
			await storage.delete(uri);

			await assert.rejects(store(Readable.from(pieces(200_000))), {
				message: "the rest did not come",
			});
			await assert.rejects(storage.retrieveStream(uri), isStorageNotFoundError);

			await store(Readable.from(pieces()));
			assert.ok((await storage.retrieve(uri)).equals(mail));
			await assert.rejects(store(Readable.from(pieces(200_000))));
			assert.ok((await storage.retrieve(uri)).equals(mail));
		});
	}
});
