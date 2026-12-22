import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentHashOf } from "./content-hash.js";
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
