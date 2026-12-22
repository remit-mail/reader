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
		const mail = eml({
			...HEADERS,
			"X-Folded": "one\r\n two",
			Subject: "a folded\r\n\tsubject",
		});
		for (let size = 1; size <= mail.length; size++) {
			assert.equal(
				await contentHashOfStream(inPieces(mail, size)),
				contentHashOf(mail),
			);
		}
	});

	// Rows hold hashes that `contentHashOf` made when it still read the header as a
	// whole. These were made by that version, and a row must keep its mail.
	describe("is the hash that rows already hold", () => {
		const folded = (bytes: number) =>
			"x"
				.repeat(998)
				.concat("\r\n ")
				.repeat(bytes / 1001);
		const blankLines = "\r\n ".repeat(500_000);
		const cases: [name: string, raw: Buffer, hash: string][] = [
			[
				"for a folded header that runs across the first MiB",
				eml({ "X-Long": folded(1_500_000), ...HEADERS }),
				"sha256:1e5990fc950031c5a44851726530376d8c2f3f8078aa2162d279da8b42d0a856",
			],
			[
				"for a subject that runs across the first MiB",
				eml({ ...HEADERS, Subject: folded(1_500_000) }),
				"sha256:4fd22d892b67469ead335c836486a0ae10c466534643dc7abadb82320d908349",
			],
			[
				"for a header that never ends",
				Buffer.from(`Subject: x\r\nX-Long: ${"a".repeat(3_000_000)}`),
				"sha256:d2f4c8b7b6836e8278470f893f3b12bd976c2702fa999de2bd62fa14841c6c9a",
			],
			[
				"for an empty Message-ID that runs across the first MiB",
				eml({ Date: HEADERS.Date, "Message-ID": `<${blankLines}>` }),
				"sha256:5b3d0caea4be66111ddf0c3b7b05ac027af7dbda676b70b8b2f314339636a516",
			],
			[
				"for a Message-ID that starts after the first MiB",
				eml({
					Date: HEADERS.Date,
					"Message-ID": `${blankLines}<report@example.com>`,
				}),
				"sha256:14d5aa66a87bc0f2f8c797235eb1f814cef5394897e391c02f6defc92dd7e2fb",
			],
		];
		for (const [name, raw, hash] of cases) {
			it(name, async () => {
				assert.equal(contentHashOf(raw), hash);
				assert.equal(
					await contentHashOfStream(inPieces(raw, 1024 * 1024)),
					hash,
				);
			});
		}
	});
});
