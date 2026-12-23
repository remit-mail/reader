import type { AddressObject } from "mailparser";
import { BodyParseError, parseMessageBody } from "./body-parse.js";

const ADDRESS_HEADERS = ["from", "to", "cc"] as const;

/** How long all headers of a forwarded message may be together. */
const HEADER_BLOCK_BYTES = 256 * 1024;

const HEADERS = [...ADDRESS_HEADERS, "subject", "date"] as const;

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

const BLANK_LINES = ["\r\n\r\n", "\n\n"];

const headerBlock = (source: Buffer): Buffer => {
	const ends = BLANK_LINES.map((line) => source.indexOf(line)).filter(
		(end) => end !== -1,
	);
	return Buffer.concat([
		source.subarray(0, Math.min(...ends, source.length)),
		Buffer.from(BLANK_LINES[0]),
	]);
};

/** Who sent a forwarded message, to whom and when. Only its headers are parsed. */
export const forwardedHeaders = async (
	source: Buffer,
): Promise<ForwardedHeaders> => {
	const parsed = await parseMessageBody(headerBlock(source), {
		maxHeadSize: HEADER_BLOCK_BYTES,
	}).catch((error: unknown) => {
		if (error instanceof BodyParseError) return undefined;
		throw error;
	});
	if (!parsed) return NO_HEADERS_READ;
	const { from, to, cc, subject, date, headers, headerLines } = parsed;
	return {
		from: addressText(from),
		to: addressText(to),
		cc: addressText(cc),
		subject,
		date: date?.toISOString(),
		leftOut: ADDRESS_HEADERS.filter(
			(name) =>
				!headers.has(name) && headerLines.some(({ key }) => key === name),
		),
	};
};
