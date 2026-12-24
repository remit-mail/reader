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
	filename: string,
	content = `in ${filename}`,
) => leaf(contentType, content, { disposition: "attachment", filename });
const multipart = (
	subtype: MultipartNode["subtype"],
	...children: MimeTreeNode[]
): MultipartNode => ({ kind: "multipart", subtype, children });

const contentsOf = async (
	parts: Parameters<typeof mapMessagePartsToContent>[0],
	source: string,
) => {
	const contents = new Map<string, string>();
	for await (const pairs of mapMessagePartsToContent(
		parts,
		Buffer.from(source),
	)) {
		for (const { partPath, content } of pairs) {
			contents.set(partPath, content.toString("utf8"));
		}
	}
	return contents;
};

/**
 * What a client shows and what each file holds, for parts listed in mail order
 * and in reverse: the store lists them by a hash. `unsized` names the parts
 * whose size the mail server left out.
 */
const read = async (tree: MultipartNode, unsized: readonly string[] = []) => {
	const inMail = treeToBodyParts(tree).map((part) =>
		unsized.includes(part.partPath) ? { ...part, sizeOctets: 0 } : part,
	);
	const source = renderEml(tree, { seed: 1 });
	const [listed, reversed] = await Promise.all(
		[inMail, [...inMail].reverse()].map(async (parts) => {
			const contents = await contentsOf(parts, source);
			return {
				shown: contents.get(renderablePart(parts)?.partPath ?? ""),
				files: inMail
					.filter((part) => part.disposition === "attachment")
					.map((part) => contents.get(part.partPath)),
			};
		}),
	);
	assert.deepEqual(reversed, listed);
	return listed;
};

describe("a mail with text files", () => {
	const notes = file("text/plain", "notes.txt");
	const page = file("text/html", "page.html");
	const log = file("text/plain", "log.txt");

	for (const [name, leaves] of [
		["after the text", [text("hello"), notes, page, log]],
		["before the text", [notes, page, log, text("hello")]],
		["around HTML", [notes, page, html("hello"), log]],
	] as const) {
		it(`shows its own text and each file has its own content, ${name}`, async () => {
			const { shown, files } = await read(multipart("mixed", ...leaves));
			assert.equal(shown, "hello");
			assert.deepEqual(
				files,
				leaves
					.filter((part) => part.disposition === "attachment")
					.map((part) => part.bytes.toString("utf8")),
			);
		});
	}

	it("keeps the line break, CRLF in the mail, that is all of a file without a size", async () => {
		const { files } = await read(
			multipart("mixed", text("hello"), file("text/plain", "line.txt", "\n")),
			["2"],
		);
		assert.deepEqual(files, ["\r\n"]);
	});
});

describe("a mail with two texts of one kind", () => {
	for (const unsized of [[], ["1"], ["2"], ["1", "2"]]) {
		it(`shows both, with no size for: ${unsized.join(", ") || "none"}`, async () => {
			const { shown } = await read(
				multipart("mixed", text("one"), text("two")),
				unsized,
			);
			assert.equal(shown, "one\ntwo");
		});
	}

	it("shows the second when the first is empty", async () => {
		const { shown } = await read(multipart("mixed", text(""), text("hello")));
		assert.equal(shown?.trim(), "hello");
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

	it("shows a delivery status in the text and leaves the file its bytes", async () => {
		const parts = walkMimeStructure(structure);
		const contents = await contentsOf(
			parts,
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
		);
		assert.deepEqual(
			[...contents.values()],
			["hello\nStatus: 5.0.0", "", "%PDF-1.4"],
		);
		assert.equal(materializedSentinelOf(parts).overwrites, true);
	});

	it("are stored again for a text file, a part without a size and a second text", () => {
		for (const tree of [
			multipart("mixed", text("a"), text("footer")),
			multipart("mixed", html("a"), file("text/plain", "notes.txt")),
			multipart("mixed", text("a"), file("application/pdf", "a.pdf", "")),
		]) {
			assert.equal(
				materializedSentinelOf(treeToBodyParts(tree)).overwrites,
				true,
			);
		}
	});

	it("are left alone in an ordinary mail", () => {
		const parts = treeToBodyParts(
			multipart(
				"mixed",
				multipart("alternative", text("a"), html("b")),
				file("application/pdf", "a.pdf"),
			),
		);
		assert.equal(materializedSentinelOf(parts).overwrites, false);
	});
});
