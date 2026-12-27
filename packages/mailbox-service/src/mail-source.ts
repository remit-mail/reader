import {
	pipeline,
	Readable,
	Transform,
	type TransformCallback,
} from "node:stream";
import { finished } from "node:stream/promises";
import type { Attachment, AttachmentStream } from "mailparser";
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
	push: (item: unknown) => boolean;
	/** Asks for the picture behind every `cid:` link, and gives the HTML with those in it. */
	updateImageLinks: (
		pictureUrl: (
			picture: Attachment,
			done: (error: null, url?: string) => void,
		) => void,
		done: (error: Error | null, html: string | false) => void,
	) => void;
}

/** Opens a mail to read it from the start. A mail can be read more than once. */
export type OpenMail = () => Readable | Promise<Readable>;

/**
 * Gets every file of a mail while the mail is read, with its place among the files.
 * The mail is read on once it is done with the file. What it returns is kept as the
 * content of the file in the parsed mail; the content is empty otherwise. `hold` reads
 * the content in place of `content`, and gives it if it fits beside the text.
 */
export type TakeFile = (
	file: AttachmentStream,
	content: Readable,
	at: number,
	hold: () => Promise<Buffer | undefined>,
) => Promise<Buffer | undefined>;

/** The text of a mail is larger than the host takes. */
export class MailTextTooLargeError extends Error {
	constructor() {
		super("The text of this message is larger than this server takes.");
		this.name = "MailTextTooLargeError";
	}
}

/** How much of a text is worked on at once. */
const TEXT_HELD = 65_536;

/** How much of a mail held in memory the parser gets at once. */
const PIECE_BYTES = 65_536;

const NO_BYTES = Buffer.alloc(0);

const PICTURE = /^image\/[\w]+$/i;
const PICTURE_LINK = /\bcid:([^'"\s]{1,256})/g;

function* piecesOf(mail: Buffer): Generator<Buffer> {
	for (let at = 0; at < mail.length; at += PIECE_BYTES) {
		yield mail.subarray(at, at + PIECE_BYTES);
	}
}

/** A mail held in memory, to read piece by piece. */
export const openBuffer =
	(mail: Buffer): OpenMail =>
	() =>
		Readable.from(piecesOf(mail), { objectMode: false });

/** The bytes of a text with every line ended by a line feed alone, in their own place. */
const withLineFeeds = (text: Buffer): Buffer => {
	let length = 0;
	for (let at = 0; at < text.length; at++) {
		if (text[at] === 0x0d && text[at + 1] === 0x0a) continue;
		text[length++] = text[at];
	}
	return text.subarray(0, length);
};

/** How much a file takes once it is written into the HTML. */
const writtenBytes = (bytes: number): number => Math.ceil(bytes / 3) * 4;

async function* followedBy(
	pieces: Buffer[],
	rest: Readable,
): AsyncGenerator<Buffer> {
	yield* pieces;
	yield* rest;
}

/**
 * Reads the text of a part in place of mailparser, in memory in proportion to the
 * text. mailparser gets empty pieces, and the text once it sets the empty text those
 * make. A piece that `fits` refuses is dropped.
 */
const readText = (
	part: TextPart,
	onHtml: (html: string) => void,
	fits: (piece: Buffer) => boolean,
): TextPart => {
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
					const chunk: Buffer | string | null = read();
					if (chunk === null || next !== stream) return chunk;
					const piece = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					if (fits(piece)) pieces.push(piece);
					return NO_BYTES;
				};
			},
		},
		textContent: {
			get: () => text,
			set: (value: string) => {
				text = value || withLineFeeds(Buffer.concat(pieces)).toString();
				pieces = [];
				if (part.contentType === "text/html") onHtml(text);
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

const isFile = (item: unknown): item is AttachmentStream =>
	typeof item === "object" &&
	item !== null &&
	"type" in item &&
	item.type === "attachment";

/**
 * A mail to parse, read piece by piece. simpleParser keeps its parser to itself, but
 * pipes the mail into it.
 */
export class MailSource extends Transform {
	parser?: TextParser;
	/** How much of the mail is read. */
	bytes = 0;
	/** What went wrong outside the mail: while it was fetched, or with a file of it. */
	failure?: { error: unknown };
	/** How much text is read. */
	textBytes = 0;
	/**
	 * The pictures the HTML shows whose link was read before them, without content if
	 * they do not fit beside the text.
	 */
	readonly pictures = new Map<unknown, Buffer | undefined>();

	private files = 0;
	private heldBytes = 0;

	constructor(
		mail: Readable,
		/** How much text the host takes, with the files that are held beside it. */
		private readonly maxTextBytes: number,
		private readonly onFile: TakeFile = async () => undefined,
		/** The content ids the HTML links to. More are added while HTML is read. */
		private readonly linked: Set<string> = new Set(),
	) {
		super();
		pipeline(mail, this, () => {});
	}

	override _transform(
		piece: Buffer,
		_encoding: BufferEncoding,
		done: TransformCallback,
	): void {
		this.bytes += piece.length;
		done(null, piece);
	}

	override _destroy(
		error: Error | null,
		done: (error?: Error | null) => void,
	): void {
		if (error) this.failure ??= { error };
		done(error);
	}

	private fail(error: unknown): void {
		this.failure ??= { error };
		this.destroy(error instanceof Error ? error : new Error(String(error)));
	}

	private get room(): number {
		return this.maxTextBytes - this.textBytes - this.heldBytes;
	}

	/** Counts a piece of text. Pictures make room for it, and only then it is too much. */
	private readonly fits = (piece: Buffer): boolean => {
		this.textBytes += piece.length;
		if (this.textBytes > this.maxTextBytes) {
			this.fail(new MailTextTooLargeError());
			return false;
		}
		for (const [file, picture] of this.pictures) {
			if (this.room >= 0) break;
			if (!picture) continue;
			this.pictures.set(file, undefined);
			this.heldBytes -= writtenBytes(picture.length);
		}
		return true;
	};

	/** The content of a file if it fits beside the text, and all of it to read. */
	private async hold(
		content: Readable,
	): Promise<{ held?: Buffer; content: Readable }> {
		const pieces: Buffer[] = [];
		let bytes = 0;
		for await (const piece of content.iterator({ destroyOnReturn: false })) {
			pieces.push(piece);
			bytes += piece.length;
			if (writtenBytes(bytes) > this.room) {
				return { content: Readable.from(followedBy(pieces, content)) };
			}
		}
		const held = Buffer.concat(pieces);
		this.heldBytes += writtenBytes(bytes);
		return { held, content: Readable.from([held]) };
	}

	/** Hands a file on, reads it to its end, and gives what is kept of it. */
	private async takeFile(
		file: AttachmentStream,
		content: Readable,
		at: number,
	): Promise<Buffer | undefined> {
		if (this.failure) return undefined;
		const { cid } = file;
		const isShown =
			cid !== undefined &&
			this.linked.has(cid) &&
			PICTURE.test(file.contentType);
		const picture = isShown ? await this.hold(content) : { content };
		if (isShown) this.pictures.set(file, picture.held);
		const kept = await this.onFile(file, picture.content, at, async () => {
			const { held } = await this.hold(picture.content);
			return held;
		});
		// mailparser holds on to a file nobody reads, and knows its size at its end.
		if (!content.readableEnded) await finished(content.resume());
		return kept;
	}

	private async *keptOf(
		file: AttachmentStream,
		content: Readable,
		at: number,
	): AsyncGenerator<Buffer> {
		const kept = await this.takeFile(file, content, at).catch(
			(error: unknown) => this.fail(error),
		);
		if (kept) yield kept;
	}

	override pipe<T extends NodeJS.WritableStream>(target: T): T {
		const parser = target as T & TextParser;
		const createNode = withoutMessageContent(parser.createNode.bind(parser));
		const processHeaders = parser.processHeaders.bind(parser);
		const addressesToHtml = parser.getAddressesHTML.bind(parser);
		const convert = parser.textToHtml.bind(parser);
		const push = parser.push.bind(parser);
		const withinBound = addressHeaderBound();
		const addLinks = (html: string): void => {
			for (const [, cid] of html.matchAll(PICTURE_LINK)) this.linked.add(cid);
		};
		parser.createNode = (part) =>
			readText(createNode(part), addLinks, this.fits);
		parser.processHeaders = (lines) => processHeaders(withinBound(lines));
		// simpleParser puts every file together before the mail is read on. It gets
		// what is kept of a file in place of the file.
		parser.push = (item) => {
			if (isFile(item)) {
				const { content } = item;
				// A mail that ends in the headers of a file leaves it without a type.
				item.contentType ||= "application/octet-stream";
				item.content = Readable.from(
					this.keptOf(item, content as Readable, this.files++),
				);
			}
			return push(item);
		};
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
