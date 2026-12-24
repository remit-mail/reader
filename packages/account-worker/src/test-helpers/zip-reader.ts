import assert from "node:assert/strict";
import { crc32, inflateRawSync } from "node:zlib";

/** Reads a ZIP the way a program does that opens one: by its contents. */
export const filesIn = (zip: Buffer): Map<string, string> => {
	const files = new Map<string, string>();
	const end = zip.length - 22;
	assert.equal(zip.readUInt32LE(end), 0x06054b50);
	let at = zip.readUInt32LE(end + 16);
	for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
		assert.equal(zip.readUInt32LE(at), 0x02014b50);
		const start = zip.readUInt32LE(at + 42);
		const nameLength = zip.readUInt16LE(at + 28);
		const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
		assert.equal(zip.readUInt32LE(start), 0x04034b50);
		const data = start + 30 + nameLength;
		const body = inflateRawSync(
			zip.subarray(data, data + zip.readUInt32LE(at + 20)),
		);
		assert.equal(body.length, zip.readUInt32LE(at + 24));
		assert.equal(crc32(body), zip.readUInt32LE(at + 16));
		files.set(name, body.toString());
		at += 46 + nameLength;
	}
	assert.equal(at, end);
	return files;
};
