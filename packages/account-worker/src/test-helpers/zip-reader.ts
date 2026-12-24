import assert from "node:assert/strict";
import { crc32, inflateRawSync } from "node:zlib";

const MAX_32 = 0xffffffff;

/**
 * What the table of contents of a ZIP says about each file, and where the table
 * starts. `tail` is the ZIP from byte `tailStart` on.
 */
export const contentsOf = (tail: Buffer, tailStart = 0) => {
	const end = tail.length - 22;
	assert.equal(tail.readUInt32LE(end), 0x06054b50);
	let count = tail.readUInt16LE(end + 10);
	let size = tail.readUInt32LE(end + 12);
	let start = tail.readUInt32LE(end + 16);
	let tableEnd = end;
	if (count === 0xffff || size === MAX_32 || start === MAX_32) {
		assert.equal(tail.readUInt32LE(end - 20), 0x07064b50);
		tableEnd = Number(tail.readBigUInt64LE(end - 12)) - tailStart;
		assert.equal(tail.readUInt32LE(tableEnd), 0x06064b50);
		count = Number(tail.readBigUInt64LE(tableEnd + 32));
		size = Number(tail.readBigUInt64LE(tableEnd + 40));
		start = Number(tail.readBigUInt64LE(tableEnd + 48));
	}
	let at = start - tailStart;
	assert.equal(at + size, tableEnd);

	const files = [];
	for (let left = count; left > 0; left -= 1) {
		assert.equal(tail.readUInt32LE(at), 0x02014b50);
		const nameEnd = at + 46 + tail.readUInt16LE(at + 28);
		const next = nameEnd + tail.readUInt16LE(at + 30);
		let inFull = nameEnd + 4;
		const numberAt = (field: number): number => {
			const value = tail.readUInt32LE(field);
			if (value < MAX_32) return value;
			assert.equal(tail.readUInt16LE(nameEnd), 1);
			inFull += 8;
			return Number(tail.readBigUInt64LE(inFull - 8));
		};
		files.push({
			name: tail.toString("utf8", at + 46, nameEnd),
			crc: tail.readUInt32LE(at + 16),
			size: numberAt(at + 24),
			compressed: numberAt(at + 20),
			offset: numberAt(at + 42),
		});
		assert.ok(inFull === next || nameEnd === next);
		at = next;
	}
	assert.equal(at, tableEnd);
	return { files, start };
};

/** Reads a ZIP the way a program does that opens one: by its contents. */
export const filesIn = (zip: Buffer): Map<string, string> =>
	new Map(
		contentsOf(zip).files.map(({ name, crc, size, compressed, offset }) => {
			assert.equal(zip.readUInt32LE(offset), 0x04034b50);
			const data = offset + 30 + zip.readUInt16LE(offset + 26);
			const body = inflateRawSync(zip.subarray(data, data + compressed));
			assert.equal(body.length, size);
			assert.equal(crc32(body), crc);
			return [name, body.toString()];
		}),
	);
