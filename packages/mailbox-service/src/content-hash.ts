import { createHash, type Hash } from "node:crypto";
import type { Readable } from "node:stream";
import { isValidMessageId } from "@remit/data-ports/id";

const IDENTITY_HEADERS: ReadonlySet<string> = new Set([
	"date",
	"from",
	"subject",
	"message-id",
]);

/**
 * For the copy that a server files of a mail it sent. From stays out, because the
 * server can write another one there when the person may not send as that address.
 */
export const SENT_COPY_HEADERS: ReadonlySet<string> = new Set([
	"date",
	"subject",
	"message-id",
]);
const CR = 0x0d;

/** Where the line feed before the first blank line is. */
const blankLineOf = (raw: Buffer): number | undefined => {
	const breaks = [raw.indexOf("\n\n"), raw.indexOf("\n\r\n")].filter(
		(index) => index !== -1,
	);
	return breaks.length === 0 ? undefined : Math.min(...breaks);
};

/** Where the line break before the first blank line starts; the end of the mail when it has none. */
const headerEndOf = (raw: Buffer): number => {
	const end = blankLineOf(raw) ?? raw.length;
	return end < raw.length && raw[end - 1] === CR ? end - 1 : end;
};

const isIdentityHeader = (
	line: string,
	headers: ReadonlySet<string>,
): boolean => {
	const colon = line.indexOf(":");
	const name = line.slice(0, Math.max(colon, 0)).trim().toLowerCase();
	if (!headers.has(name)) return false;
	return name !== "message-id" || isValidMessageId(line.slice(colon + 1));
};

/** The hash of a mail up to the end of `start`, which holds all of its headers. */
const hashFrom = (start: Buffer, headers: ReadonlySet<string>): Hash => {
	const headerEnd = headerEndOf(start);
	const headerLines = start
		.toString("latin1", 0, headerEnd)
		.split(/\r?\n(?![ \t])/)
		.map((line) => line.replace(/\r?\n/g, "\r\n"));

	const hash = createHash("sha256");
	for (const line of headerLines) {
		if (!isIdentityHeader(line, headers)) continue;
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
export const contentHashOf = (
	raw: Buffer,
	headers = IDENTITY_HEADERS,
): string => digestOf(hashFrom(raw, headers));

/** `contentHashOf` a mail that passes by piece by piece. */
export const contentHasher = (
	headers = IDENTITY_HEADERS,
): {
	add: (piece: Buffer) => void;
	digest: () => string;
} => {
	const start: Buffer[] = [];
	let end = Buffer.alloc(0);
	let hash: Hash | undefined;
	return {
		add: (piece) => {
			if (hash) {
				hash.update(piece);
				return;
			}
			start.push(piece);
			// A blank line can lie across two pieces.
			end = Buffer.concat([end.subarray(-2), piece]);
			if (blankLineOf(end) !== undefined)
				hash = hashFrom(Buffer.concat(start), headers);
		},
		digest: () => digestOf(hash ?? hashFrom(Buffer.concat(start), headers)),
	};
};

/** `contentHashOf` a mail that is read piece by piece. */
export const contentHashOfStream = async (
	mail: Readable,
	headers = IDENTITY_HEADERS,
): Promise<string> => {
	const hasher = contentHasher(headers);
	for await (const piece of mail) hasher.add(piece);
	return hasher.digest();
};
