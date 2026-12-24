import { Readable } from "node:stream";
import { addressHeaderBound, type HeaderLine } from "./address-headers.js";

/** What mailparser made of a part, in the tree it puts the text together from. */
export interface TextPart {
	contentType?: string;
	/** The decoded bytes of a text. mailparser reads the last stream it sets. */
	contentStream?: Readable;
	textContent?: string;
	/** Decodes the content of the part. mailparser waits for the end of it. */
	decoder?: Readable;
	children: TextPart[];
}

/** A part as the mail is split, before mailparser makes one of its own of it. */
interface SplitPart {
	/** Whether it is a message forwarded inside the mail that is read as part of it. */
	messageNode?: boolean;
}

/** The part of its parser that mailparser does not describe. */
interface TextParser {
	createNode: (part: SplitPart) => TextPart;
	processHeaders: (lines: readonly HeaderLine[]) => unknown;
	getAddressesHTML: (addresses: unknown) => string;
	/** The headers of the mail itself, once those are read. */
	headers: unknown;
	textToHtml: (text: string) => string;
	tree: TextPart;
	hasHtml: boolean;
	/** The HTML of the mail, once it is put together. */
	html?: string | false;
	hasText: boolean;
	getTextContent: () => { text?: string };
}

/** How much of a text is worked on at once. */
const TEXT_HELD = 65_536;

const NO_BYTES = Buffer.alloc(0);

/** The bytes of a text with every line ended by a line feed alone, in their own place. */
const withLineFeeds = (text: Buffer): Buffer => {
	let length = 0;
	for (let at = 0; at < text.length; at++) {
		if (text[at] === 0x0d && text[at + 1] === 0x0a) continue;
		text[length++] = text[at];
	}
	return text.subarray(0, length);
};

/**
 * Reads the text of a part in place of mailparser, in memory in proportion to the
 * text. mailparser gets empty pieces, and the text once it sets the empty text those
 * make.
 */
const readText = (part: TextPart): TextPart => {
	let stream: Readable | undefined;
	let pieces: Buffer[] = [];
	let text: string | undefined;
	return Object.defineProperties(part, {
		contentStream: {
			get: () => stream,
			set: (next: Readable) => {
				stream = next;
				const read = next.read.bind(next);
				next.read = () => {
					const piece: Buffer | string | null = read();
					if (piece === null || next !== stream) return piece;
					pieces.push(typeof piece === "string" ? Buffer.from(piece) : piece);
					return NO_BYTES;
				};
			},
		},
		textContent: {
			get: () => text,
			set: (value: string) => {
				text = value || withLineFeeds(Buffer.concat(pieces)).toString();
				pieces = [];
			},
		},
	});
};

/** A message read as part of the mail has no content of its own, only parts. */
const withoutMessageContent =
	(createNode: TextParser["createNode"]): TextParser["createNode"] =>
	(part) => {
		const node = createNode(part);
		if (part.messageNode) node.decoder = undefined;
		return node;
	};

/** The start of a text up to the end of a line, a word or a whole character. */
const stretchOf = (text: string, at: number): string => {
	const stretch = text.slice(at, at + TEXT_HELD);
	if (at + TEXT_HELD >= text.length) return stretch;
	const end = stretch.lastIndexOf("\n") + 1 || stretch.lastIndexOf(" ") + 1;
	if (end > 0) return stretch.slice(0, end);
	return /[\uD800-\uDBFF]/.test(stretch.slice(-1))
		? stretch.slice(0, -1)
		: stretch;
};

/**
 * The HTML `convert` makes of a plain text, in one `<p>` for every paragraph, made
 * of one stretch of the text at a time.
 */
export const textToHtml = (
	text: string,
	convert: (text: string) => string,
): string => {
	if (text.length <= TEXT_HELD) return convert(text);
	let html = "";
	let space = "";
	let lineEnds = 0;
	const addSpace = (added: string): void => {
		space += added;
		lineEnds += added.split("\n").length - 1;
	};
	for (let at = 0; at < text.length; ) {
		const stretch = stretchOf(text, at);
		at += stretch.length;
		const start = stretch.length - stretch.trimStart().length;
		addSpace(stretch.slice(0, start));
		const words = stretch.trim();
		if (words === "") continue;
		if (html !== "" && lineEnds > 1) html += "</p><p>";
		else if (html !== "") html += lineEnds === 1 ? "<br/>" : space;
		html += convert(words).slice("<p>".length, -"</p>".length);
		space = "";
		lineEnds = 0;
		addSpace(stretch.slice(start + words.length));
	}
	return `<p>${html}</p>`;
};

/** A mail to parse. simpleParser keeps its parser to itself, but pipes the mail into it. */
export class MailSource extends Readable {
	parser?: TextParser;

	constructor(private readonly source: Buffer) {
		super();
	}

	override _read(): void {
		this.push(this.source);
		this.push(null);
	}

	override pipe<T extends NodeJS.WritableStream>(target: T): T {
		const parser = target as T & TextParser;
		const createNode = withoutMessageContent(parser.createNode.bind(parser));
		const processHeaders = parser.processHeaders.bind(parser);
		const addressesToHtml = parser.getAddressesHTML.bind(parser);
		const convert = parser.textToHtml.bind(parser);
		const withinBound = addressHeaderBound();
		parser.createNode = (part) => readText(createNode(part));
		parser.processHeaders = (lines) => processHeaders(withinBound(lines));
		// Only the HTML above a message forwarded inside the mail shows addresses.
		parser.getAddressesHTML = (addresses) =>
			parser.headers ? addressesToHtml(addresses) : "";
		// Plain text is written into the HTML of a mail that has any. After that
		// mailparser makes HTML of the text alone, which nothing reads.
		parser.textToHtml = (text) =>
			parser.hasHtml && !parser.html ? textToHtml(text, convert) : "";
		this.parser = parser;
		return super.pipe(target);
	}
}
