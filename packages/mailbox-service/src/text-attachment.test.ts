import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderablePart } from "@remit/data-ports/message-parts";
import {
	mapMessagePartsToContent,
	materializedSentinelOf,
} from "./body-part-mapper.js";
import { type MimeNode, walkMimeStructure } from "./mime-walker.js";
import {
	type LeafContentType,
	type LeafNode,
	type MimeTreeNode,
	type MultipartNode,
	renderEml,
	treeToBodyParts,
} from "./test-helpers/mime-tree-generator.js";

const leaf = (
	contentType: LeafContentType,
	content: string,
	rest: Partial<LeafNode> = {},
): LeafNode => ({
	kind: "leaf",
	contentType,
	bytes: Buffer.from(content),
	...rest,
});
const text = (content: string) => leaf("text/plain", content);
const html = (content: string) => leaf("text/html", content);
const file = (
	contentType: LeafContentType,
	disposition: "attachment" | "inline",
	filename: string,
) => leaf(contentType, `in ${filename}`, { disposition, filename });
const multipart = (
	subtype: MultipartNode["subtype"],
	...children: MimeTreeNode[]
): MultipartNode => ({ kind: "multipart", subtype, children });

const read = async (tree: MultipartNode) => {
	const parts = treeToBodyParts(tree);
	const pairs = await mapMessagePartsToContent(
		parts,
		Buffer.from(renderEml(tree, { seed: 1 })),
	);
	const contents = pairs.map((pair) => pair.content.toString("utf8"));
	const shownPath = renderablePart(parts)?.partPath;
	return {
		shown: contents[pairs.findIndex((pair) => pair.partPath === shownPath)],
		contents,
	};
};

describe("a mail with text files", () => {
	for (const disposition of ["attachment", "inline"] as const) {
		const notes = file("text/plain", disposition, "notes.txt");
		const page = file("text/html", disposition, "page.html");
		const log = file("text/plain", disposition, "log.txt");

		for (const [name, leaves] of [
			["after the text", [text("hello"), notes, page, log]],
			["before the text", [notes, page, log, text("hello")]],
			["around the text", [notes, text("hello"), page, log]],
			["around HTML", [notes, page, html("hello"), log]],
		] as const) {
			it(`shows its own text and each ${disposition} file has its own content, ${name}`, async () => {
				const { shown, contents } = await read(multipart("mixed", ...leaves));
				assert.equal(shown, "hello");
				assert.deepEqual(
					contents,
					leaves.map(({ bytes }) => bytes.toString("utf8")),
				);
			});
		}
	}

	it("keeps showing a named page with its pictures, beside a file", async () => {
		const { shown, contents } = await read(
			multipart(
				"mixed",
				multipart(
					"alternative",
					text("plain"),
					multipart(
						"related",
						file("text/html", "inline", "body.html"),
						file("image/png", "inline", "a.png"),
					),
				),
				file("text/plain", "inline", "notes.txt"),
			),
		);
		assert.equal(shown, "in body.html");
		assert.deepEqual(contents, [
			"plain",
			"in body.html",
			"in a.png",
			"in notes.txt",
		]);
	});

	it("keeps the bytes of a file that is not UTF-8", async () => {
		const source = [
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"hello",
			"--b",
			'Content-Type: text/plain; charset=iso-8859-1; name="notes.txt"',
			"Content-Disposition: inline",
			"",
			"caf\u00e9",
			"--b--",
			"",
		].join("\r\n");
		const [, notes] = await mapMessagePartsToContent(
			treeToBodyParts(
				multipart(
					"mixed",
					text("hello"),
					file("text/plain", "inline", "notes.txt"),
				),
			),
			Buffer.from(source, "latin1"),
		);
		assert.deepEqual(notes.content, Buffer.from("caf\u00e9", "latin1"));
	});

	it("reads both kinds inside a forwarded message", async () => {
		const inner = renderEml(
			multipart(
				"mixed",
				file("text/plain", "attachment", "notes.txt"),
				file("text/plain", "inline", "log.txt"),
				text("forwarded"),
			),
			{ seed: 1 },
		);
		const named = (part: string, disposition: string): MimeNode => ({
			part,
			type: "text/plain",
			size: 9,
			disposition,
			parameters: { name: "a.txt" },
		});
		const source = [
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="outer"',
			"",
			"--outer",
			"Content-Type: text/plain",
			"",
			"see below",
			"--outer",
			"Content-Type: message/rfc822",
			"",
			inner,
			"--outer--",
			"",
		].join("\r\n");
		const pairs = await mapMessagePartsToContent(
			walkMimeStructure({
				type: "multipart/mixed",
				childNodes: [
					{ part: "1", type: "text/plain", size: 9 },
					{
						part: "2",
						type: "message/rfc822",
						size: inner.length,
						childNodes: [
							{
								part: "2",
								type: "multipart/mixed",
								childNodes: [
									named("2.1", "attachment"),
									named("2.2", "inline"),
									{ part: "2.3", type: "text/plain", size: 9 },
								],
							},
						],
					},
				],
			}),
			Buffer.from(source),
		);
		assert.deepEqual(
			pairs
				.filter((pair) => pair.partPath !== "2")
				.map((pair) => [pair.partPath, pair.content.toString("utf8")]),
			[
				["1", "see below"],
				["2.1", "in notes.txt"],
				["2.2", "in log.txt"],
				["2.3", "forwarded"],
			],
		);
	});

	it("keeps an empty first text empty and shows the one with text", async () => {
		const { shown, contents } = await read(
			multipart("mixed", text(""), text("hello")),
		);
		assert.equal(shown, "hello");
		assert.deepEqual(contents, ["", "hello"]);
	});

	it("lists a page before the HTML text of a mixed branch as a file", async () => {
		const { shown, contents } = await read(
			multipart(
				"alternative",
				text("plain"),
				multipart(
					"mixed",
					file("text/html", "inline", "notes.html"),
					html("hello"),
				),
			),
		);
		assert.equal(shown, "hello");
		assert.deepEqual(contents, ["plain", "in notes.html", "hello"]);
	});

	it("reads a text whose size the server left out, in its own charset", async () => {
		const [body] = await mapMessagePartsToContent(
			walkMimeStructure({ type: "text/plain" }),
			Buffer.from(
				"Content-Type: text/plain; charset=iso-8859-1\r\n\r\ncaf\u00e9",
				"latin1",
			),
		);
		assert.equal(body.content.toString("utf8"), "caf\u00e9");
	});

	it("tells an empty text from a text without a size", async () => {
		const tree = multipart("mixed", text(""), text("hello"), text("bye"));
		const pairs = await mapMessagePartsToContent(
			treeToBodyParts(tree).map((part) => ({ ...part, sizeOctets: 0 })),
			Buffer.from(renderEml(tree, { seed: 1 })),
		);
		assert.deepEqual(
			pairs.map((pair) => pair.content.toString("utf8")),
			["", "hello\nbye", ""],
		);
	});

	it("keeps text that goes on after a picture", async () => {
		const { shown } = await read(
			multipart(
				"mixed",
				text("one"),
				file("image/png", "inline", "a.png"),
				text("two"),
			),
		);
		assert.equal(shown, "one\ntwo");
	});
});

describe("parts that were once stored wrong", () => {
	const structure: MimeNode = {
		type: "multipart/report",
		childNodes: [
			{ part: "1", type: "text/plain", size: 5 },
			{ part: "2", type: "message/delivery-status", size: 13 },
			{
				part: "3",
				type: "application/pdf",
				size: 8,
				disposition: "attachment",
			},
		],
	};

	it("gives each part its own bytes, and stores wrong parts again", async () => {
		const parts = walkMimeStructure(structure);
		const pairs = await mapMessagePartsToContent(
			parts,
			Buffer.from(
				[
					'Content-Type: multipart/report; boundary="b"',
					"",
					"--b",
					"",
					"hello",
					"--b",
					"Content-Type: message/delivery-status",
					"",
					"Status: 5.0.0",
					"--b",
					"Content-Type: application/pdf",
					"Content-Disposition: attachment",
					"",
					"%PDF-1.4",
					"--b--",
					"",
				].join("\r\n"),
			),
		);
		assert.deepEqual(
			pairs.map((pair) => pair.content.toString("utf8")),
			["hello", "Status: 5.0.0", "%PDF-1.4"],
		);
		assert.equal(materializedSentinelOf(parts).overwrites, true);
	});

	it("leaves the stored parts of an ordinary mail alone", () => {
		const parts = treeToBodyParts(
			multipart(
				"mixed",
				multipart("alternative", text("a"), html("b")),
				file("application/pdf", "attachment", "a.pdf"),
			),
		);
		assert.equal(materializedSentinelOf(parts).overwrites, false);
	});

	it("stores a text without a size again", () => {
		const parts = walkMimeStructure({ type: "text/plain" });
		assert.equal(materializedSentinelOf(parts).overwrites, true);
	});
});
