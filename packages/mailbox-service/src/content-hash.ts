import { createHash } from "node:crypto";
import { isValidMessageId } from "@remit/data-ports/id";

const IDENTITY_HEADERS = new Set(["date", "from", "subject", "message-id"]);
const CR = 0x0d;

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

/**
 * What identifies a mail across folders, UIDs and servers: a hash of its Date,
 * From, Subject and Message-ID lines as sent, and its whole body. The other
 * headers stay out, because a server may add its own when it files the mail.
 * A missing or empty Message-ID line is skipped, so mail without one keeps the
 * hash its junk rescue was recorded under.
 */
export const contentHashOf = (raw: Buffer): string => {
	const headerEnd = headerEndOf(raw);
	const headerLines = raw
		.toString("latin1", 0, headerEnd)
		.split(/\r?\n(?![ \t])/)
		.map((line) => line.replace(/\r?\n/g, "\r\n"));

	const hash = createHash("sha256");
	for (const line of headerLines.filter(isIdentityHeader)) {
		hash.update(`${line}\r\n`);
	}
	hash.update(raw.subarray(headerEnd));
	return `sha256:${hash.digest("hex")}`;
};
