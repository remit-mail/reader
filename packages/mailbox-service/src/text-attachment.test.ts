import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderablePart } from "@remit/data-ports/message-parts";
import { mapMessagePartsToContent } from "./body-part-mapper.js";
import { type MimeNode, walkMimeStructure } from "./mime-walker.js";

interface Leaf {
	type: string;
	content: string | Buffer;
	disposition?: string;
	filename?: string;
	charset?: string;
}

const text = (content: string): Leaf => ({ type: "text/plain", content });
const html = (content: string): Leaf => ({ type: "text/html", content });
const file = (
	type: string,
	disposition: string | undefined,
	filename: string,
): Leaf => ({ type, disposition, filename, content: `in ${filename}` });

const mixed = (...leaves: Leaf[]): { source: string; structure: MimeNode } => ({
	source: [
		"Subject: made up",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		...leaves.flatMap((leaf) => [
			"--b",
			`Content-Type: ${leaf.type}; charset=${leaf.charset ?? "utf-8"}${leaf.filename ? `; name="${leaf.filename}"` : ""}`,
			"Content-Transfer-Encoding: base64",
			...(leaf.disposition
				? [`Content-Disposition: ${leaf.disposition}`]
				: []),
			"",
			Buffer.from(leaf.content).toString("base64"),
		]),
		"--b--",
		"",
	].join("\r\n"),
	structure: {
		type: "multipart/mixed",
		childNodes: leaves.map((leaf, index) => ({
			part: String(index + 1),
			type: leaf.type,
			size: leaf.content.length,
			disposition: leaf.disposition,
			parameters: leaf.filename ? { name: leaf.filename } : {},
		})),
	},
});

const read = async ({ source, structure }: ReturnType<typeof mixed>) => {
	const parts = walkMimeStructure(structure);
	const pairs = await mapMessagePartsToContent(parts, Buffer.from(source));
	const contents = pairs.map((pair) => pair.content.toString("utf8"));
	const shownPath = renderablePart(parts)?.partPath;
	return {
		shown: contents[pairs.findIndex((pair) => pair.partPath === shownPath)],
		contents,
	};
};

describe("a mail with text files", () => {
	for (const disposition of ["attachment", "inline"]) {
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
				const { shown, contents } = await read(mixed(...leaves));
				assert.equal(shown, "hello");
				assert.deepEqual(
					contents,
					leaves.map((leaf) => leaf.content),
				);
			});
		}
	}

	it("keeps the bytes of a file that is not UTF-8", async () => {
		const bytes = Buffer.from("caf\u00e9", "latin1");
		const { source, structure } = mixed(text("hello"), {
			...file("text/plain", "inline", "notes.txt"),
			charset: "iso-8859-1",
			content: bytes,
		});
		const [, notes] = await mapMessagePartsToContent(
			walkMimeStructure(structure),
			Buffer.from(source),
		);
		assert.deepEqual(notes.content, bytes);
	});

	it("reads both kinds inside a forwarded message", async () => {
		const inner = mixed(
			file("text/plain", "attachment", "notes.txt"),
			file("text/plain", "inline", "log.txt"),
			text("forwarded"),
		);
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
			inner.source,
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
						size: inner.source.length,
						childNodes: [
							{
								...inner.structure,
								part: "2",
								childNodes: inner.structure.childNodes?.map((node) => ({
									...node,
									part: `2.${node.part}`,
								})),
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

	it("is not left without text by an empty first part", async () => {
		const { shown } = await read(mixed(text(""), text("hello")));
		assert.equal(shown, "hello");
	});

	it("keeps text that goes on after a picture", async () => {
		const picture = file("image/png", "inline", "a.png");
		const { shown } = await read(mixed(text("one"), picture, text("two")));
		assert.equal(shown, "one\ntwo");
	});

	it("gives a file to no other part", async () => {
		const { contents } = await read(
			mixed(
				text("hello"),
				{ type: "message/delivery-status", content: "Status: 5.0.0" },
				file("text/plain", "attachment", "notes.txt"),
			),
		);
		assert.deepEqual(contents.slice(1), ["", "in notes.txt"]);
	});
});
