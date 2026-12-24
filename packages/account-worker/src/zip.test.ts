import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import { filesIn } from "./test-helpers/zip-reader.js";
import { type ContentsStore, type ZipFile, zipOf } from "./zip.js";

describe("zipOf", () => {
	const pieces: Buffer[] = [];
	const contents: ContentsStore = {
		write: async (piece, bytes) => {
			pieces[piece] = Buffer.from(bytes);
		},
		read: async (piece) => Readable.from([pieces[piece]]),
	};
	const zipped = (files: [name: string, body: string][]) =>
		buffer(
			zipOf(
				(async function* (): AsyncGenerator<ZipFile> {
					for (const [name, body] of files) {
						yield { name, body: Readable.from([Buffer.from(body)]) };
					}
				})(),
				contents,
			),
		);

	it("holds every file, also an empty one and one with a name in UTF-8", async () => {
		const files: [string, string][] = [
			["a/één.eml", "Subject: one\r\n\r\nbody"],
			["b/empty.eml", ""],
		];

		assert.deepEqual([...filesIn(await zipped(files))], files);
		assert.deepEqual(filesIn(await zipped([])), new Map());
		assert.equal(pieces.length, 0);
	});

	it("puts contents that it stored in pieces back in order", async () => {
		const files = Array.from({ length: 40 }, (_, i): [string, string] => [
			`${i}-${"n".repeat(60_000)}`,
			`body ${i}`,
		]);

		assert.deepEqual([...filesIn(await zipped(files))], files);
		assert.equal(pieces.length, 2);
	});
});
