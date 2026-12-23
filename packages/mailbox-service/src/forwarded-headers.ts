import type { AddressObject } from "mailparser";
import { parsePartSource } from "./body-part-mapper.js";

export interface ForwardedHeaders {
	from?: string;
	to?: string;
	cc?: string;
	subject?: string;
	date?: string;
}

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
	const { from, to, cc, subject, date } = await parsePartSource(
		headerBlock(source),
	);
	return {
		from: addressText(from),
		to: addressText(to),
		cc: addressText(cc),
		subject,
		date: date?.toISOString(),
	};
};
