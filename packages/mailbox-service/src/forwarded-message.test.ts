import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MailParser } from "mailparser";
import { mapMessagePartsToContent } from "./body-part-mapper.js";
import { type MimeNode, walkMimeStructure } from "./mime-walker.js";

const FIXTURE = readFileSync(
	resolve(
		dirname(fileURLToPath(import.meta.url)),
		"../../e2e/fixtures/mime-adversarial/04-forwarded-rfc822-with-attachments.eml",
	),
	"utf8",
).replace(/\r?\n/g, "\r\n");

type TransformCall = Parameters<MailParser["_transform"]>;

const ATTACHED = 'Content-Disposition: attachment; filename="forwarded.eml"';
const INLINE = 'Content-Disposition: inline; filename="forwarded.eml"';

/** Fixture 04 as imapflow hands it over: the forwarded message's root reuses part "2". */
const structure = (disposition: string): MimeNode => ({
	type: "multipart/mixed",
	childNodes: [
		{ part: "1", type: "text/plain", encoding: "7bit", size: 115 },
		{
			part: "2",
			type: "message/rfc822",
			encoding: "7bit",
			size: 638,
			disposition,
			dispositionParameters: { filename: "forwarded.eml" },
			childNodes: [
				{
					part: "2",
					type: "multipart/mixed",
					childNodes: [
						{ part: "2.1", type: "text/plain", encoding: "7bit", size: 40 },
						{
							part: "2.2",
							type: "application/pdf",
							encoding: "base64",
							size: 44,
							disposition: "attachment",
							dispositionParameters: { filename: "original.pdf" },
						},
					],
				},
			],
		},
	],
});

const forwardedSource = (): string => {
	const start = FIXTURE.indexOf("From: carol@example.com");
	const end = FIXTURE.indexOf("\r\n--=_adv04_outer_=--");
	return FIXTURE.slice(start, end);
};

const contentsOf = async (
	root: MimeNode,
	source: string,
): Promise<Map<string, string>> => {
	const contents = new Map<string, string>();
	for await (const pairs of mapMessagePartsToContent(
		walkMimeStructure(root),
		Buffer.from(source),
	)) {
		for (const { partPath, content } of pairs) {
			contents.set(partPath, content.toString("utf8"));
		}
	}
	return contents;
};

const storedContent = (source: string, disposition: string) =>
	contentsOf(structure(disposition), source);

describe("a forwarded message/rfc822 part", () => {
	it("is stored as its own part, apart from the message it carries", () => {
		const records = walkMimeStructure(structure("attachment"));

		assert.deepEqual(
			records.map((record) => [
				record.partPath,
				record.parentPartPath,
				`${record.mediaType}/${record.mediaSubtype}`,
			]),
			[
				["0", null, "MULTIPART/mixed"],
				["1", "0", "TEXT/plain"],
				["2", "0", "MESSAGE/rfc822"],
				["2.0", "2", "MULTIPART/mixed"],
				["2.1", "2.0", "TEXT/plain"],
				["2.2", "2.0", "APPLICATION/pdf"],
			],
		);
		const forwarded = records.find((record) => record.partPath === "2");
		assert.equal(forwarded?.isMultipart, false);
		assert.equal(forwarded?.dispositionFilename, "forwarded.eml");
	});

	for (const [disposition, header] of [
		["attachment", ATTACHED],
		["inline", INLINE],
	] as const) {
		it(`stores the raw forwarded message and its own parts' bytes when it is ${disposition}`, async () => {
			const content = await storedContent(
				FIXTURE.replace(ATTACHED, header),
				disposition,
			);

			assert.deepEqual([...content.keys()], ["1", "2", "2.1", "2.2"]);
			assert.match(content.get("1") ?? "", /Forwarding the message below/);
			assert.equal(
				(content.get("2") ?? "").trimEnd(),
				forwardedSource().trimEnd(),
			);
			assert.equal(
				(content.get("2.1") ?? "").trimEnd(),
				"Original message body before forwarding.",
			);
			assert.equal(content.get("2.2"), "%PDF-1.4\n%adv 04 inner pdf\n%EOF\n");
		});
	}

	it("is stored with its parts empty when it cannot be parsed itself", async (t) => {
		const { _transform } = MailParser.prototype;
		t.mock.method(
			MailParser.prototype,
			"_transform",
			function (this: MailParser, ...[mail, encoding, done]: TransformCall) {
				if (mail.toString().startsWith("From: carol@example.com")) {
					done(new Error("refused"));
					return;
				}
				_transform.call(this, mail, encoding, done);
			},
		);

		const content = await storedContent(FIXTURE, "attachment");

		assert.match(content.get("1") ?? "", /Forwarding the message below/);
		assert.equal(
			(content.get("2") ?? "").trimEnd(),
			forwardedSource().trimEnd(),
		);
		assert.equal(content.get("2.1"), "");
		assert.equal(content.get("2.2"), "");
	});

	it("stores the parts of a message forwarded inside another one", async () => {
		const structure: MimeNode = {
			type: "message/rfc822",
			childNodes: [
				{
					type: "message/rfc822",
					childNodes: [{ type: "text/plain", size: 5 }],
				},
			],
		};
		const innermost = "Content-Type: text/plain\r\n\r\nhello";
		const inner = `Content-Type: message/rfc822\r\n\r\n${innermost}`;

		assert.deepEqual(
			[
				...(await contentsOf(
					structure,
					`Content-Type: message/rfc822\r\n\r\n${inner}`,
				)),
			],
			[
				["0", inner],
				["0.0", innermost],
				["0.0.0", "hello"],
			],
		);
	});
});
