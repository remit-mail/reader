import { Readable } from "node:stream";
import type { QuarantineItem } from "@remit/data-ports";
import { QuarantineFailureCode } from "@remit/domain-enums";
import type { MailParserOptions, ParsedMail } from "mailparser";
import { htmlToIndexedText } from "./html-text.js";

type FailureCode = QuarantineItem["failureCode"];

/**
 * The message body could not be parsed.
 *
 * This type is the whole reason the sync path can quarantine anything. Before
 * it, every catch site on the body path saw one undifferentiated `unknown`
 * covering mailparser, S3, the database and SQS alike, so "the message is built in
 * a way Remit could not read" was indistinguishable from "S3 returned a 503".
 * Recording the second as the first advances the cursor past mail that is
 * perfectly fine and never fetches it again.
 *
 * Only {@link parseMessageBody} constructs one, and its catch covers reading the
 * mail and nothing else — so an instance of this type is proof that the message,
 * not the infrastructure, is what failed. Everything else propagates.
 */
export class BodyParseError extends Error {
	readonly failureCode: FailureCode;

	constructor(cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(message, { cause });
		this.name = "BodyParseError";
		this.failureCode = classifyBodyParseFailure(message);
	}
}

/**
 * mailparser reports its refusals as free text with no stable type, code or
 * class, so the closed failure vocabulary can only name a defect it can
 * recognise without reading parser prose. The charset decoder is the one that
 * says the same thing every time, because the sentence comes from iconv rather
 * than the parser. Anything else is `UnreadableBody`, and the parser's own
 * words go to `failureMessage`, which is shown on screen and never published.
 *
 * Guessing more finely than this would put a wrong, unfalsifiable code in the
 * title of an issue filed under the user's own account.
 */
const UNKNOWN_CHARSET = /unknown charset|unsupported charset|invalid encoding/i;

const classifyBodyParseFailure = (message: string): FailureCode =>
	UNKNOWN_CHARSET.test(message)
		? QuarantineFailureCode.UnknownCharset
		: QuarantineFailureCode.UnreadableBody;

/** What mailparser made of a part, in the tree it puts the text together from. */
interface TextPart {
	contentType?: string;
	textContent?: string;
	children: TextPart[];
}

/** The part of its parser that mailparser does not describe. */
interface TextParser {
	options: MailParserOptions;
	tree: TextPart;
	hasHtml: boolean;
	hasText: boolean;
	getTextContent: () => { text?: string };
}

/** simpleParser keeps its parser to itself, but pipes the mail into it. */
class MailSource extends Readable {
	parser?: TextParser;

	constructor(private readonly source: Buffer) {
		super();
	}

	override _read(): void {
		this.push(this.source);
		this.push(null);
	}

	override pipe<T extends NodeJS.WritableStream>(parser: T): T {
		this.parser = parser as T & TextParser;
		return super.pipe(parser);
	}
}

/** Makes plain text of the HTML parts that say something the plain text does not. */
const convertHtml = (part: TextPart, isAlternative = false): void => {
	if (part.contentType === "text/html" && !isAlternative) {
		part.textContent = htmlToIndexedText(part.textContent ?? "");
		part.contentType = "text/plain";
	}
	const areAlternative =
		isAlternative || part.contentType === "multipart/alternative";
	for (const child of part.children) convertHtml(child, areAlternative);
};

/**
 * Parse a mail into something in proportion to it. The plain text is as the sender
 * wrote it, with the text of every HTML part that is no alternative to it in its
 * place; mailparser converts no HTML itself. It writes no more pictures into the
 * HTML than the mail holds: any other stays a `cid:` link, which a client resolves
 * by the content id of the part.
 */
export const parseMail = async (
	source: Buffer,
	options: MailParserOptions = {},
): Promise<ParsedMail> => {
	const { simpleParser } = await import("mailparser");
	const stream = new MailSource(source);
	const parsed = await simpleParser(stream, {
		...options,
		skipHtmlToText: true,
		maxInlinedImagesSize: source.length,
	});
	const { parser } = stream;
	if (!parser?.hasText || !parser.hasHtml) return parsed;
	convertHtml(parser.tree);
	parser.hasHtml = false;
	parser.options.skipTextToHtml = true;
	return { ...parsed, text: parser.getTextContent().text };
};

/** A mail without plain text gets the text of its HTML. */
const parseWithText = async (body: Buffer): Promise<ParsedMail> => {
	const parsed = await parseMail(body);
	const { html, text = "" } = parsed;
	if (!html || text.trim() !== "") return parsed;
	return { ...parsed, text: htmlToIndexedText(html), isTextFromHtml: true };
};

/**
 * Parse a raw RFC822 body, distinguishing a message defect from everything
 * else. The catch covers the parse and the text made of the HTML; nothing that
 * touches storage, the queue or the database may be moved inside it.
 */
export const parseMessageBody = (body: Buffer): Promise<ParsedMail> =>
	parseWithText(body).catch((error: unknown) => {
		throw new BodyParseError(error);
	});
