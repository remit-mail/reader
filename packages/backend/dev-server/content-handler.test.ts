import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
	type ContentRecords,
	contentHeaders,
	parseContentStorageKey,
	recordedType,
	type ServeContentDeps,
	serveContent,
} from "./content-handler.js";

const PART_KEY = "accounts/cfg-1/acc-1/messages/msg-1/parts/1.2";

const baseDeps = (
	over: Partial<ServeContentDeps> = {},
): { deps: ServeContentDeps; cues: Array<Record<string, unknown>> } => {
	const cues: Array<Record<string, unknown>> = [];
	const deps: ServeContentDeps = {
		readObject: async () => null,
		recordedType: async () => "text/html",
		lookupMessage: async () => ({ mailboxId: "mbx-1", uid: 42 }),
		requestBodySync: async (input) => {
			cues.push(input);
		},
		...over,
	};
	return { deps, cues };
};

describe("parseContentStorageKey", () => {
	it("extracts account + message ids from a part key", () => {
		assert.deepEqual(parseContentStorageKey(PART_KEY), {
			accountConfigId: "cfg-1",
			accountId: "acc-1",
			messageId: "msg-1",
		});
	});

	it("returns null for a non-matching key", () => {
		assert.equal(parseContentStorageKey("nope/whatever"), null);
	});
});

describe("contentHeaders", () => {
	const protection = {
		"Cache-Control": "private, no-cache",
		"Content-Disposition": "attachment",
		"Content-Security-Policy":
			"sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'",
		"X-Content-Type-Options": "nosniff",
	};

	for (const [given, sent] of [
		["text/html", "text/html"],
		["image/svg+xml", "image/svg+xml"],
		["TEXT/HTML; charset=utf-8", "text/html"],
		["text/html\r\nset-cookie: a=b", "application/octet-stream"],
		["text/html,text/plain", "application/octet-stream"],
		["html", "application/octet-stream"],
		[undefined, "application/octet-stream"],
	]) {
		it(`sends ${JSON.stringify(given)} as ${sent}, with the protection`, () => {
			assert.deepEqual(contentHeaders(given), {
				"Content-Type": sent,
				...protection,
			});
		});
	}
});

describe("recordedType", () => {
	const FILE_KEY = "accounts/cfg-1/acc-1/outbox/draft-1/attachments/file-1";
	const records = {
		envelope: {
			listBodyParts: async () => [
				{ partPath: "1", mediaType: "text", mediaSubtype: "plain" },
				{ partPath: "1.2", mediaType: "text", mediaSubtype: "html" },
			],
		},
		outboxAttachment: {
			listFor: async () => [
				{ storageKey: FILE_KEY, contentType: "image/svg+xml" },
			],
		},
	} as unknown as ContentRecords;

	it("is the type of that part of the mail, or of that file of a draft", async () => {
		assert.equal(await recordedType(records, PART_KEY), "text/html");
		assert.equal(await recordedType(records, FILE_KEY), "image/svg+xml");
	});

	it("is unknown for a file that no record has", async () => {
		assert.equal(await recordedType(records, `${PART_KEY}.9`), undefined);
		assert.equal(await recordedType(records, `${FILE_KEY}9`), undefined);
		assert.equal(await recordedType(records, "elsewhere"), undefined);
	});
});

describe("serveContent", () => {
	it("returns 200 with decompressed bytes when the object is present", async () => {
		const { deps, cues } = baseDeps({
			readObject: async () => gzipSync(Buffer.from("hello body")),
		});

		const result = await serveContent(deps, {
			fullPath: "/x/parts/1.2",
			storageKey: PART_KEY,
		});

		assert.equal(result.status, 200);
		assert.deepEqual(result.headers, {
			...contentHeaders("text/html"),
			"X-Remit-Partition": "cfg-1",
		});
		assert.equal(result.body.toString(), "hello body");
		assert.equal(cues.length, 0);
	});

	it("returns 202 + Retry-After and re-arms the cue when the object is missing", async () => {
		const { deps, cues } = baseDeps({ readObject: async () => null });

		const result = await serveContent(deps, {
			fullPath: "/x/parts/1.2",
			storageKey: PART_KEY,
		});

		assert.equal(result.status, 202);
		assert.equal(result.headers["Retry-After"], "1");
		assert.equal(result.headers["X-Remit-Partition"], "cfg-1");
		assert.equal(cues.length, 1, "cue re-armed exactly once");
		assert.deepEqual(cues[0], {
			accountId: "acc-1",
			mailboxId: "mbx-1",
			messageId: "msg-1",
			uid: 42,
		});
	});

	it("still answers 202 (no cue) when the message row is gone", async () => {
		const { deps, cues } = baseDeps({
			readObject: async () => null,
			lookupMessage: async () => null,
		});

		const result = await serveContent(deps, {
			fullPath: "/x/parts/1.2",
			storageKey: PART_KEY,
		});

		assert.equal(result.status, 202);
		assert.equal(cues.length, 0);
	});

	it("propagates a non-missing read error so the route 500s", async () => {
		const { deps } = baseDeps({
			readObject: async () => {
				throw new Error("EACCES");
			},
		});

		await assert.rejects(
			() =>
				serveContent(deps, { fullPath: "/x/parts/1.2", storageKey: PART_KEY }),
			/EACCES/,
		);
	});
});
