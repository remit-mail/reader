import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentHashOf, contentHashOfStream } from "./content-hash.js";
import { eml } from "./test-helpers/fake-imap.js";

const HEADERS = {
	Date: "Mon, 01 Jan 2024 10:00:00 +0000",
	"Message-ID": "<report@example.com>",
};

describe("contentHashOf", () => {
	it("stays the same when a server adds a header line", () => {
		assert.equal(
			contentHashOf(eml({ "X-Spam-Status": "Yes", ...HEADERS })),
			contentHashOf(eml(HEADERS)),
		);
	});

	it("differs on the body and on every identity header", () => {
		const hashes = [
			eml(HEADERS),
			eml(HEADERS, "another body"),
			eml({ ...HEADERS, Date: "Mon, 01 Jan 2024 10:00:01 +0000" }),
			eml({ ...HEADERS, From: "Other <other@example.com>" }),
			eml({ ...HEADERS, Subject: "Another" }),
			eml({ ...HEADERS, "Message-ID": "<resend@example.com>" }),
		].map(contentHashOf);

		assert.equal(new Set(hashes).size, hashes.length);
	});

	for (const { name, raw } of [
		{ name: "no Message-ID", raw: "" },
		{ name: "an empty Message-ID", raw: "Message-ID: <>\r\n" },
	]) {
		it(`keeps the hash a rescue recorded for mail with ${name}`, () => {
			assert.equal(
				contentHashOf(
					Buffer.from(
						`From: Sender <sender@example.com>\r\nSubject: Caf\xe9\r\n folded\r\n${raw}Date: yesterday\r\n\r\nbody`,
						"latin1",
					),
				),
				"sha256:b8790caedfe42f7e6d8e631b6239f4e551c1828aa9ca6201b6a72b64fd9e364a",
			);
		});
	}
});

describe("contentHashOfStream", () => {
	const inPieces = async function* (raw: Buffer, size: number) {
		for (let at = 0; at < raw.length; at += size) {
			yield raw.subarray(at, at + size);
		}
	};

	it("is the same hash, wherever the mail is cut", async () => {
		const mail = eml(HEADERS);
		for (let size = 1; size <= mail.length; size++) {
			assert.equal(
				await contentHashOfStream(inPieces(mail, size)),
				contentHashOf(mail),
			);
		}
	});

	it("is the same hash for a header that never ends", async () => {
		const mail = Buffer.from(`Subject: x\r\nX-Long: ${"a".repeat(3_000_000)}`);

		assert.equal(
			await contentHashOfStream(inPieces(mail, 65_536)),
			contentHashOf(mail),
		);
	});

	// Every piece after the first is the same memory, filled again. A hash that
	// kept the pieces to join them later would see the last one many times.
	it("keeps no piece of a large mail", async () => {
		const start = eml(HEADERS, "a".repeat(1024 * 1024));
		const count = 8;
		const reused = async function* () {
			yield start;
			const piece = Buffer.alloc(1024);
			for (let i = 0; i < count; i++) yield piece.fill(i);
		};
		const whole = Buffer.concat([
			start,
			...Array.from({ length: count }, (_, i) => Buffer.alloc(1024, i)),
		]);

		assert.equal(await contentHashOfStream(reused()), contentHashOf(whole));
	});
});
