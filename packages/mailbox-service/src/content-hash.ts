import { createHash } from "node:crypto";
import { isValidMessageId } from "@remit/data-ports/id";

const IDENTITY_HEADERS = new Set(["date", "from", "subject", "message-id"]);
const LONGEST_NAME = Math.max(...[...IDENTITY_HEADERS].map((n) => n.length));

const PIECE_BYTES = 64 * 1024;

const HEADER_END = /\r?\n\r?\n/;
/** Between two header lines. A line that starts with a space or tab continues the one before it. */
const LINE_BREAK = /\r?\n(?![ \t])/;
/** A line break at the end of a piece: what it means depends on what comes next. */
const OPEN_BREAK = /(?:\r?\n)?\r?$/;

/** Whether a header line is part of the identity; undefined while its start does not say so yet. */
const isIdentityHeader = (start: string): boolean | undefined => {
	const colon = start.indexOf(":");
	if (colon === -1) {
		return start.trim().length > LONGEST_NAME ? false : undefined;
	}
	const name = start.slice(0, colon).trim().toLowerCase();
	if (!IDENTITY_HEADERS.has(name)) return false;
	if (name !== "message-id") return true;
	return isValidMessageId(start.slice(colon + 1)) || undefined;
};

/**
 * Hashes a mail that is given piece by piece. A header line that stays out of the
 * hash is dropped as it arrives and one that is in it is hashed as it arrives, so
 * neither a long header nor a long body is held.
 */
const contentHasher = () => {
	const hash = createHash("sha256");
	let inHeader = true;
	let openBreak = "";
	let lineStart = "";
	let isIdentity: boolean | undefined;

	const addToLine = (part: string): void => {
		const text = part.replace(/\r?\n/g, "\r\n");
		if (isIdentity === undefined) {
			lineStart += text;
			isIdentity = isIdentityHeader(lineStart);
			if (isIdentity) hash.update(lineStart);
			return;
		}
		if (isIdentity) hash.update(text);
	};
	const endLine = (): void => {
		if (isIdentity) hash.update("\r\n");
		lineStart = "";
		isIdentity = undefined;
	};
	const addHeader = (text: string): void => {
		for (const [i, part] of text.split(LINE_BREAK).entries()) {
			if (i > 0) endLine();
			addToLine(part);
		}
	};

	return {
		add: (piece: Buffer): void => {
			if (!inHeader) {
				hash.update(piece);
				return;
			}
			const text = openBreak + piece.toString("latin1");
			const end = HEADER_END.exec(text)?.index;
			if (end === undefined) {
				openBreak = OPEN_BREAK.exec(text)?.[0] ?? "";
				addHeader(text.slice(0, text.length - openBreak.length));
				return;
			}
			addHeader(text.slice(0, end));
			endLine();
			inHeader = false;
			hash.update(text.slice(end), "latin1");
		},
		digest: (): string => {
			if (inHeader) {
				addHeader(openBreak);
				endLine();
			}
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
	for (let at = 0; at < raw.length; at += PIECE_BYTES) {
		hasher.add(raw.subarray(at, at + PIECE_BYTES));
	}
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
