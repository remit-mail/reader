import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import type { StorageService } from "@remit/storage-service";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";

const SECRET = "a-signing-secret-of-at-least-32-characters";
const OWNER = "cfg-owner";
const STRANGER = "cfg-stranger";
const ARCHIVE = Buffer.from("PK\u0003\u0004 the whole mailbox");

let basePath: string;
let storage: StorageService;
let server: Server;

const linkTo = async (key: string, ttlSeconds = 60): Promise<URL> =>
	new URL(await storage.getPresignedDownloadUrl(key, ttlSeconds));

before(async () => {
	basePath = await mkdtemp(join(process.cwd(), ".tmp-export-route-"));
	process.env.STORAGE_LOCAL_PATH = basePath;
	process.env.BETTER_AUTH_SECRET = SECRET;
	process.env.SERVER_PORT = "0";
	process.env.CORS_ALLOWED_ORIGINS = "*";

	server = (await import("./server.js")).listener;
	if (!server.listening) {
		await new Promise<void>((resolve) => server.once("listening", resolve));
	}
	// Set after the import, so the app enforces signatures as a self-hosted
	// server does without starting the identity service.
	process.env.DATA_BACKEND = "sqlite";

	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	storage = createFilesystemStorageService(basePath, {
		origin: `http://127.0.0.1:${port}`,
		signingSecret: SECRET,
	});
});

after(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await rm(basePath, { recursive: true, force: true });
});

describe("GET /content for an export archive", () => {
	it("downloads the archive as a ZIP, whole or from where it broke off", async () => {
		const link = await linkTo(
			await storage.storeExportArchiveStream(
				OWNER,
				"job",
				Readable.from([ARCHIVE]),
			),
		);

		const whole = await fetch(link);
		assert.equal(whole.status, 200);
		assert.equal(whole.headers.get("content-type"), "application/zip");
		assert.equal(
			whole.headers.get("content-disposition"),
			'attachment; filename="remit-export-job.zip"',
		);
		assert.equal(whole.headers.get("cache-control"), "private, no-store");
		assert.deepEqual(Buffer.from(await whole.arrayBuffer()), ARCHIVE);

		const rest = await fetch(link, { headers: { range: "bytes=4-" } });
		assert.equal(rest.status, 206);
		assert.deepEqual(
			Buffer.from(await rest.arrayBuffer()),
			ARCHIVE.subarray(4),
		);
	});

	it("refuses a link without a signature, for another person's archive, or past its end", async () => {
		const key = await storage.storeExportArchiveStream(
			OWNER,
			"guarded",
			Readable.from([ARCHIVE]),
		);

		const unsigned = await linkTo(key);
		unsigned.search = "";
		assert.equal((await fetch(unsigned)).status, 401);

		const borrowed = await linkTo(key.replace(OWNER, STRANGER));
		borrowed.pathname = `/content/${key}`;
		assert.equal((await fetch(borrowed)).status, 403);

		assert.equal((await fetch(await linkTo(key, -20))).status, 403);
	});

	it("closes the connection when the disk fails halfway", async (t) => {
		const link = await linkTo(
			await storage.storeExportArchiveStream(
				OWNER,
				"unreadable",
				Readable.from([ARCHIVE]),
			),
		);
		const disk = new Readable({ read() {} });
		disk.push(ARCHIVE.subarray(0, 4));
		t.mock.method(fs, "createReadStream", () => disk);

		const response = await fetch(link, { signal: AbortSignal.timeout(5_000) });
		assert.equal(response.status, 200);
		assert.ok(response.body);
		const reader = response.body.getReader();
		const { value } = await reader.read();
		assert.deepEqual(Buffer.from(value ?? []), ARCHIVE.subarray(0, 4));

		disk.destroy(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
		await assert.rejects(reader.read(), { name: "TypeError" });
	});

	it("answers 404 once the archive is gone", async () => {
		const link = await linkTo(
			await storage.storeExportArchiveStream(
				OWNER,
				"erased",
				Readable.from([ARCHIVE]),
			),
		);
		await storage.deleteExportArchive(OWNER, "erased");
		assert.equal((await fetch(link)).status, 404);
	});
});
