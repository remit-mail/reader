import { createHash, type Hash } from "node:crypto";

const IDENTITY_HEADERS = new Set(["date", "from", "subject", "message-id"]);
const LONGEST_NAME = Math.max(...[...IDENTITY_HEADERS].map((n) => n.length));

const PIECE_BYTES = 64 * 1024;

const HEADER_END = /\r?\n\r?\n/;
/** Between two header lines. A line that starts with a space or tab continues the one before it. */
const LINE_BREAK = /\r?\n(?![ \t])/;
/** A line break at the end of a piece: what it means depends on what comes next. */
const OPEN_BREAK = /(?:\r?\n)?\r?$/;

/** Finds what makes a Message-ID a valid one, by the rule of `isValidMessageId`. */
const ID_TEXT = /[^\s<>]|>\s*</;

/**
 * Tells from a header line that arrives in parts whether it is part of the
 * identity; undefined while the parts so far do not say so. It keeps a few
 * characters, however long the line is.
 */
const identityHeaderReader = () => {
	let isIdentity: boolean | undefined;
	let name = "";
	let inValue = false;
	let closed = "";

	const readName = (part: string): string => {
		const colon = part.indexOf(":");
		const start = (name + (colon === -1 ? part : part.slice(0, colon)))
			.trimStart()
			.toLowerCase();
		const word = start.trimEnd();
		if (word.length > LONGEST_NAME) isIdentity = false;
		name = start.length > word.length ? `${word} ` : word;
		if (colon === -1 || isIdentity === false) return "";
		inValue = true;
		if (!IDENTITY_HEADERS.has(word)) isIdentity = false;
		else if (word !== "message-id") isIdentity = true;
		return part.slice(colon + 1);
	};

	return (part: string): boolean | undefined => {
		if (isIdentity !== undefined) return isIdentity;
		const value = inValue ? part : readName(part);
		if (isIdentity !== undefined) return isIdentity;
		if (ID_TEXT.test(closed + value)) isIdentity = true;
		else if (value.includes(">")) closed = ">";
		return isIdentity;
	};
};

/**
 * Hashes a mail that is given piece by piece, and holds none of it. A header line
 * is hashed as it arrives. While it is not known whether the line counts, the hash
 * from before it is kept, to go back to when it does not.
 */
const contentHasher = () => {
	let hash = createHash("sha256");
	let inHeader = true;
	let openBreak = "";
	let readLine = identityHeaderReader();
	let withoutLine: Hash | undefined;

	const addToLine = (part: string, ends: boolean): void => {
		const isIdentity = readLine(part) ?? (ends ? false : undefined);
		if (isIdentity === false) {
			hash = withoutLine ?? hash;
		} else {
			if (isIdentity === undefined) withoutLine ??= hash.copy();
			hash.update(part.replace(/\r?\n/g, "\r\n"));
			if (ends) hash.update("\r\n");
		}
		if (isIdentity !== undefined) withoutLine = undefined;
		if (ends) readLine = identityHeaderReader();
	};
	const addHeader = (text: string, ends: boolean): void => {
		const parts = text.split(LINE_BREAK);
		for (const [i, part] of parts.entries()) {
			addToLine(part, ends || i < parts.length - 1);
		}
	};
	const add = (piece: Buffer): void => {
		if (!inHeader) {
			hash.update(piece);
			return;
		}
		const text = openBreak + piece.toString("latin1");
		const end = HEADER_END.exec(text)?.index;
		if (end === undefined) {
			openBreak = OPEN_BREAK.exec(text)?.[0] ?? "";
			addHeader(text.slice(0, text.length - openBreak.length), false);
			return;
		}
		addHeader(text.slice(0, end), true);
		inHeader = false;
		hash.update(text.slice(end), "latin1");
	};

	return {
		add: (raw: Buffer): void => {
			for (let at = 0; at < raw.length; at += PIECE_BYTES) {
				add(raw.subarray(at, at + PIECE_BYTES));
			}
		},
		digest: (): string => {
			if (inHeader) addHeader(openBreak, true);
			return `sha256:${hash.digest("hex")}`;
		},
	};
};

/**
 * What identifies a mail across folders, UIDs and servers: a hash of its Date,
 * From, Subject and Message-ID lines as sent, and its whole body. The other
 * headers stay out, because a server may add its own when it files the mail.
 * A missing or empty Message-ID line is skipped, so mail without one keeps the
 * hash its junk rescue was recorded under.
 */
export const contentHashOf = (raw: Buffer): string => {
	const hasher = contentHasher();
	hasher.add(raw);
	return hasher.digest();
};

/** The same hash of a mail that arrives in pieces. It never holds the mail, however large that is. */
export const contentHashOfStream = async (
	pieces: AsyncIterable<Buffer>,
): Promise<string> => {
	const hasher = contentHasher();
	for await (const piece of pieces) hasher.add(piece);
	return hasher.digest();
};
