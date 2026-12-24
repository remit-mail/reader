import { pipeline, type Readable } from "node:stream";
import { crc32, createDeflateRaw } from "node:zlib";

export interface ZipFile {
	readonly name: string;
	readonly body: Readable;
}

/** Keeps pieces of a list until the ZIP needs it, by number. */
export interface PieceStore {
	/** `bytes` holds the next piece once this has ended. */
	write(piece: number, bytes: Buffer): Promise<void>;
	read(piece: number): Promise<Readable>;
}

const PIECE_BYTES = 1024 * 1024;

/** A list with a line for each of many mails, which goes to `store` and not in memory. */
export class LongList {
	// One buffer for the lines, because a small Buffer that is kept keeps the
	// whole pool alive that Node cut it from.
	private readonly held = Buffer.alloc(PIECE_BYTES);
	private heldBytes = 0;
	private pieces = 0;

	constructor(private readonly store: PieceStore) {}

	/** Adds a line, which has to fit in one piece. */
	async add(line: Buffer): Promise<void> {
		if (this.heldBytes + line.length > PIECE_BYTES) {
			await this.store.write(
				this.pieces,
				this.held.subarray(0, this.heldBytes),
			);
			this.pieces += 1;
			this.heldBytes = 0;
		}
		this.heldBytes += line.copy(this.held, this.heldBytes);
	}

	async *read(): AsyncGenerator<Buffer> {
		for (let piece = 0; piece < this.pieces; piece += 1) {
			yield* await this.store.read(piece);
		}
		yield this.held.subarray(0, this.heldBytes);
	}
}

const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;
const VERSION = 45;
const MADE_ON_UNIX = (3 << 8) | VERSION;
const REGULAR_FILE = 0o100644 * 2 ** 16;
// The sizes follow the data, and the name is UTF-8.
const FLAGS = 0x0808;
const DEFLATED = 8;

/** Little-endian numbers, each as its bytes and its value. */
const fields = (...numbers: [bytes: 2 | 4 | 8, value: number][]) =>
	Buffer.concat(
		numbers.map(([bytes, value]) => {
			const field = Buffer.alloc(bytes);
			if (bytes === 8) field.writeBigUInt64LE(BigInt(value));
			else field.writeUIntLE(value, 0, bytes);
			return field;
		}),
	);

interface Sizes {
	crc: number;
	compressed: number;
	size: number;
}

/** The part that the header of a file and its line in the contents share. */
const describeFile = (
	name: Buffer,
	addedAt: Date,
	{ crc, compressed, size }: Sizes,
	extraBytes: number,
): Buffer =>
	fields(
		[2, VERSION],
		[2, FLAGS],
		[2, DEFLATED],
		[
			2,
			(addedAt.getUTCHours() << 11) |
				(addedAt.getUTCMinutes() << 5) |
				(addedAt.getUTCSeconds() >> 1),
		],
		[
			2,
			((addedAt.getUTCFullYear() - 1980) << 9) |
				((addedAt.getUTCMonth() + 1) << 5) |
				addedAt.getUTCDate(),
		],
		[4, crc],
		[4, Math.min(compressed, MAX_32)],
		[4, Math.min(size, MAX_32)],
		[2, name.length],
		[2, extraBytes],
	);

/** What follows the data of a file. */
export const sizesAfter = ({ crc, compressed, size }: Sizes): Buffer => {
	const bytes = compressed < MAX_32 && size < MAX_32 ? 4 : 8;
	return fields([4, 0x08074b50], [4, crc], [bytes, compressed], [bytes, size]);
};

/** A number too large for four bytes is written as `MAX_32`, and in full after the name. */
export const contentsLine = (
	name: Buffer,
	addedAt: Date,
	sizes: Sizes,
	offset: number,
): Buffer => {
	const large = [sizes.size, sizes.compressed, offset].filter(
		(value) => value >= MAX_32,
	);
	const inFull =
		large.length === 0
			? Buffer.alloc(0)
			: fields(
					[2, 1],
					[2, 8 * large.length],
					...large.map((value): [8, number] => [8, value]),
				);
	return Buffer.concat([
		fields([4, 0x02014b50], [2, MADE_ON_UNIX]),
		describeFile(name, addedAt, sizes, inFull.length),
		fields(
			[2, 0],
			[2, 0],
			[2, 0],
			[4, REGULAR_FILE],
			[4, Math.min(offset, MAX_32)],
		),
		name,
		inFull,
	]);
};

export const ending = (count: number, start: number, size: number): Buffer => {
	const large =
		count < MAX_16 && start < MAX_32 && size < MAX_32
			? Buffer.alloc(0)
			: fields(
					[4, 0x06064b50],
					[8, 44],
					[2, VERSION],
					[2, VERSION],
					[4, 0],
					[4, 0],
					[8, count],
					[8, count],
					[8, size],
					[8, start],
					[4, 0x07064b50],
					[4, 0],
					[8, start + size],
					[4, 1],
				);
	return Buffer.concat([
		large,
		fields(
			[4, 0x06054b50],
			[2, 0],
			[2, 0],
			[2, Math.min(count, MAX_16)],
			[2, Math.min(count, MAX_16)],
			[4, Math.min(size, MAX_32)],
			[4, Math.min(start, MAX_32)],
			[2, 0],
		),
	]);
};

/**
 * A ZIP of `files`, made while it is read. One file is open at a time. The table
 * of contents comes last and has a line for every file.
 */
export async function* zipOf(
	files: AsyncIterable<ZipFile>,
	contents: PieceStore,
): AsyncGenerator<Buffer> {
	let offset = 0;
	let count = 0;
	let contentsBytes = 0;
	const lines = new LongList(contents);

	for await (const { name: path, body } of files) {
		try {
			const name = Buffer.from(path);
			const addedAt = new Date();
			const start = offset;
			const sizes: Sizes = { crc: 0, compressed: 0, size: 0 };
			const header = Buffer.concat([
				fields([4, 0x04034b50]),
				describeFile(name, addedAt, sizes, 0),
				name,
			]);
			offset += header.length;
			yield header;

			const deflated = pipeline(
				body,
				async function* (source: AsyncIterable<Buffer>) {
					for await (const chunk of source) {
						sizes.crc = crc32(chunk, sizes.crc);
						sizes.size += chunk.length;
						yield chunk;
					}
				},
				createDeflateRaw({ level: 6 }),
				() => {},
			);
			for await (const chunk of deflated) {
				sizes.compressed += chunk.length;
				yield chunk;
			}
			const trailer = sizesAfter(sizes);
			offset += sizes.compressed + trailer.length;
			yield trailer;

			const line = contentsLine(name, addedAt, sizes, start);
			await lines.add(line);
			contentsBytes += line.length;
			count += 1;
		} finally {
			body.destroy();
		}
	}

	yield* lines.read();
	yield ending(count, offset, contentsBytes);
}
