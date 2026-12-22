import { createHash, type Hash } from "node:crypto";
import { isValidMessageId } from "@remit/data-ports/id";

const IDENTITY_HEADERS = new Set(["date", "from", "subject", "message-id"]);
const CR = 0x0d;

/**
 * How far into a mail its header is looked for, far beyond what any real mail
 * needs. What comes after counts as body, so a header without an end cannot fill
 * the memory of the host.
 */
const HEADER_WINDOW_BYTES = 1024 * 1024;

/** Where the line break before the first blank line starts; the end of the mail when it has none. */
const headerEndOf = (raw: Buffer): number => {
	const breaks = [raw.indexOf("\n\n"), raw.indexOf("\n\r\n")].filter(
		(index) => index !== -1,
	);
	if (breaks.length === 0) return raw.length;
	const end = Math.min(...breaks);
	return raw[end - 1] === CR ? end - 1 : end;
};

const isIdentityHeader = (line: string): boolean => {
	const colon = line.indexOf(":");
	const name = line.slice(0, Math.max(colon, 0)).trim().toLowerCase();
	if (!IDENTITY_HEADERS.has(name)) return false;
	return name !== "message-id" || isValidMessageId(line.slice(colon + 1));
};

/** The hash of a mail up to here, given its first `HEADER_WINDOW_BYTES`; the rest is added as it is. */
const hashOfStart = (start: Buffer): Hash => {
	const headerEnd = headerEndOf(start);
	const headerLines = start
		.toString("latin1", 0, headerEnd)
		.split(/\r?\n(?![ \t])/)
		.map((line) => line.replace(/\r?\n/g, "\r\n"));

	const hash = createHash("sha256");
	for (const line of headerLines.filter(isIdentityHeader)) {
		hash.update(`${line}\r\n`);
	}
	return hash.update(start.subarray(headerEnd));
};

const digestOf = (hash: Hash): string => `sha256:${hash.digest("hex")}`;

/**
 * What identifies a mail across folders, UIDs and servers: a hash of its Date,
 * From, Subject and Message-ID lines as sent, and its whole body. The other
 * headers stay out, because a server may add its own when it files the mail.
 * A missing or empty Message-ID line is skipped, so mail without one keeps the
 * hash its junk rescue was recorded under.
 */
export const contentHashOf = (raw: Buffer): string =>
	digestOf(
		hashOfStart(raw.subarray(0, HEADER_WINDOW_BYTES)).update(
			raw.subarray(HEADER_WINDOW_BYTES),
		),
	);

/** The same hash of a mail that arrives in pieces. It never holds the mail, however large that is. */
export const contentHashOfStream = async (
	pieces: AsyncIterable<Buffer>,
): Promise<string> => {
	const start: Buffer[] = [];
	let held = 0;
	let hash: Hash | undefined;
	for await (const piece of pieces) {
		if (hash) {
			hash.update(piece);
			continue;
		}
		start.push(piece);
		held += piece.length;
		if (held < HEADER_WINDOW_BYTES) continue;
		const read = Buffer.concat(start);
		hash = hashOfStart(read.subarray(0, HEADER_WINDOW_BYTES)).update(
			read.subarray(HEADER_WINDOW_BYTES),
		);
	}
	return digestOf(hash ?? hashOfStart(Buffer.concat(start)));
};
