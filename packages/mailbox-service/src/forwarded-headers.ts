import type { AddressObject } from "mailparser";
import { ADDRESS_HEADER_BYTES } from "./address-headers.js";
import { parseMail } from "./body-parse.js";

/** In the order they are read. */
const HEADERS = ["from", "subject", "date", "to", "cc"] as const;

type ForwardedHeader = (typeof HEADERS)[number];

export interface ForwardedHeaders
	extends Partial<Record<ForwardedHeader, string>> {
	/** The headers that are too long to read. */
	leftOut: readonly ForwardedHeader[];
}

/** What there is to say about a forwarded message that is too large to read. */
export const NO_HEADERS_READ: ForwardedHeaders = { leftOut: HEADERS };

const addressText = (
	addresses: AddressObject | AddressObject[] | undefined,
): string | undefined =>
	addresses &&
	[addresses]
		.flat()
		.map(({ text }) => text)
		.join(", ");

const LINE_FEED = 0x0a;

const headerBlock = (source: Buffer): Buffer => {
	const ends = ["\r\n\r\n", "\n\n"]
		.map((blankLine) => source.indexOf(blankLine))
		.filter((end) => end !== -1);
	return source.subarray(0, Math.min(...ends, source.length));
};

/** Every line of one header, or undefined when those are longer than `maxBytes`. */
const headerWithin = (
	block: Buffer,
	header: ForwardedHeader,
	maxBytes: number,
): string[] | undefined => {
	const name = new RegExp(`^${header}[ \\t]*:`, "i");
	const lines: string[] = [];
	let left = maxBytes;
	let isHeader = false;
	for (let at = 0; at < block.length; ) {
		const lineFeed = block.indexOf(LINE_FEED, at);
		const end = lineFeed === -1 ? block.length : lineFeed;
		const start = block.toString("latin1", at, Math.min(at + 32, end));
		if (!/^[ \t]/.test(start)) isHeader = name.test(start);
		if (isHeader) {
			left -= end + 1 - at;
			if (left < 0) return undefined;
			// "From :" at the start would be read as the first line of a mailbox file.
			lines.push(
				block.toString("latin1", at, end).replace(name, `${header}:`),
			);
		}
		at = end + 1;
	}
	return lines;
};

/** Who sent a forwarded message, to whom and when. Only these headers are parsed. */
export const forwardedHeaders = async (
	source: Buffer,
): Promise<ForwardedHeaders> => {
	const block = headerBlock(source);
	const read: string[] = [];
	const leftOut: ForwardedHeader[] = [];
	let left = ADDRESS_HEADER_BYTES;
	for (const header of HEADERS) {
		const lines = headerWithin(block, header, left);
		if (!lines) {
			leftOut.push(header);
			continue;
		}
		for (const line of lines) left -= line.length + 1;
		read.push(...lines);
	}
	const { from, to, cc, subject, date } = await parseMail(
		Buffer.from(read.join("\n"), "latin1"),
	);
	return {
		from: addressText(from),
		to: addressText(to),
		cc: addressText(cc),
		subject,
		date: date?.toISOString(),
		leftOut,
	};
};
