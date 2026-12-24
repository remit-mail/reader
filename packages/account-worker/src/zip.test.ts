import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import { contentsOf, filesIn } from "./test-helpers/zip-reader.js";
import {
	type ContentsStore,
	contentsLine,
	ending,
	sizesAfter,
	type ZipFile,
	zipOf,
} from "./zip.js";

const FOUR_BYTES = 0xffffffff;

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

describe("a ZIP with large numbers", () => {
	const tableOf = (
		files: { size: number; compressed: number; offset: number }[],
		start: number,
	) => {
		const lines = Buffer.concat(
			files.map(({ offset, ...sizes }, i) =>
				contentsLine(
					Buffer.from(`${i}`),
					new Date(),
					{ crc: i, ...sizes },
					offset,
				),
			),
		);
		return contentsOf(
			Buffer.concat([lines, ending(files.length, start, lines.length)]),
			start,
		);
	};

	it("says each size and place in full from four bytes on", () => {
		const numbers = [1, FOUR_BYTES - 1, FOUR_BYTES, FOUR_BYTES + 1, 2 ** 40];
		const files = numbers.flatMap((size) =>
			numbers.flatMap((compressed) =>
				numbers.map((offset) => ({ size, compressed, offset })),
			),
		);

		for (const start of numbers) {
			const table = tableOf(files, start);
			assert.equal(table.start, start);
			assert.deepEqual(
				table.files,
				files.map((file, i) => ({ name: `${i}`, crc: i, ...file })),
			);
		}
	});

	it("counts its files in full from two bytes on", () => {
		for (const count of [65_535, 65_536]) {
			const files = Array.from({ length: count }, (_, offset) => ({
				size: 1,
				compressed: 3,
				offset,
			}));
			assert.equal(tableOf(files, 1).files.length, count);
		}
	});

	it("gives both sizes after the data eight bytes when one needs them", () => {
		const after = (compressed: number, size: number) =>
			sizesAfter({ crc: 7, compressed, size });

		assert.equal(after(FOUR_BYTES - 1, FOUR_BYTES - 1).length, 16);
		for (const [compressed, size] of [
			[5, FOUR_BYTES],
			[FOUR_BYTES, 5],
		]) {
			const bytes = after(compressed, size);
			assert.equal(bytes.length, 24);
			assert.equal(Number(bytes.readBigUInt64LE(8)), compressed);
			assert.equal(Number(bytes.readBigUInt64LE(16)), size);
		}
	});
});
