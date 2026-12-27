import type { QuarantineItem } from "@remit/data-ports";
import { QuarantineFailureCode } from "@remit/domain-enums";
import type { MailParserOptions, ParsedMail } from "mailparser";
import { isCalendar } from "./calendar-parts.js";
import { htmlToIndexedText } from "./html-text.js";
import {
	MailSource,
	MailTextTooLargeError,
	type OpenMail,
	openBuffer,
	type TakeFile,
	type TextPart,
} from "./mail-source.js";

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
 * Only this module constructs one, and only for what the parser refused — so an
 * instance of this type is proof that the message, not the infrastructure, is what
 * failed. Everything else propagates, also what goes wrong while the mail is fetched
 * piece by piece or while a file of it is stored.
 */
export class BodyParseError extends Error {
	readonly failureCode: FailureCode;

	constructor(cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(message, { cause });
		this.name = "BodyParseError";
		this.failureCode =
			cause instanceof MailTextTooLargeError
				? QuarantineFailureCode.TooLarge
				: classifyBodyParseFailure(message);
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

const parseError = (error: unknown): BodyParseError =>
	error instanceof BodyParseError ? error : new BodyParseError(error);

/** What a read that broke off ends with: too much text is up to the mail as well. */
const failureOf = ({ error }: { error: unknown }): unknown =>
	error instanceof MailTextTooLargeError ? parseError(error) : error;

/** What is made of a mail once it is read. If that fails, the mail is what failed. */
const madeOf = <T>(make: () => T): T => {
	try {
		return make();
	} catch (error) {
		throw parseError(error);
	}
};

/**
 * The HTML with every picture it shows written into it, and the content ids of the
 * pictures that came by before a link to them.
 */
const withPictures = (
	parser: NonNullable<MailSource["parser"]>,
	pictures: ReadonlyMap<unknown, Buffer | undefined>,
): Promise<{ html: string | false; missed: Set<string> }> =>
	new Promise((resolve, reject) => {
		const missed = new Set<string>();
		parser.updateImageLinks(
			(file, done) => {
				const picture = pictures.get(file);
				if (!pictures.has(file) && file.cid) missed.add(file.cid);
				done(
					null,
					picture &&
						`data:${file.contentType};base64,${picture.toString("base64")}`,
				);
			},
			(error, html) => (error ? reject(error) : resolve({ html, missed })),
		);
	});

/**
 * Parse a mail into something in proportion to its text. The plain text is as the
 * sender wrote it, with the text of every HTML part that is no alternative to it in
 * its place; mailparser converts no HTML itself. It writes no more pictures into the
 * HTML than the mail holds and than fit beside the text in `maxTextBytes`: any other
 * stays a `cid:` link, which a client resolves by the content id of the part. A mail
 * with more text than that is refused as `TooLarge`. Its files never count.
 *
 * The mail is read piece by piece. A file goes to `take` as it comes by, and its
 * content is empty in the result unless `take` returns it. A mail whose pictures come
 * before the HTML that shows them is read again for that HTML.
 */
export const parseMail = async (
	open: OpenMail,
	maxTextBytes: number,
	options: MailParserOptions = {},
	take?: TakeFile,
	linked?: Set<string>,
): Promise<ParsedMail> => {
	const { simpleParser } = await import("mailparser");
	const settings = { ...options, skipHtmlToText: true, keepCidLinks: true };
	const stream = new MailSource(await open(), maxTextBytes, take, linked);
	const parsed = await simpleParser(stream, settings)
		.catch((error: unknown) => {
			throw stream.failure ? failureOf(stream.failure) : parseError(error);
		})
		.finally(() => stream.destroy());
	const { failure, parser, pictures } = stream;
	if (failure) throw failureOf(failure);
	if (!parser) return parsed;

	Object.assign(settings, {
		maxInlinedImagesSize: Math.min(
			stream.bytes,
			maxTextBytes - stream.textBytes,
		),
	});
	let { html, missed } = await withPictures(parser, pictures).catch(
		(error: unknown) => {
			throw parseError(error);
		},
	);
	if (missed.size > 0) {
		pictures.clear();
		({ html = false } = await parseMail(
			open,
			maxTextBytes,
			options,
			undefined,
			missed,
		));
	}
	const mail: ParsedMail = { ...parsed, html };
	if (!parser.hasText || !parser.hasHtml) return mail;
	return madeOf(() => {
		convertHtml(parser.tree);
		parser.hasHtml = false;
		return { ...mail, text: parser.getTextContent().text };
	});
};

/** Nothing reads the content of a file from the parsed mail, except of an invitation. */
const keepCalendars: TakeFile = async (file, _content, _at, hold) =>
	isCalendar(file) ? hold() : undefined;

/**
 * Parse a raw RFC822 body, distinguishing a message defect from everything else: a
 * mail that cannot be read, because the storage or the connection fails, rejects with
 * the error of that. A mail without plain text gets the text of its HTML.
 */
export const parseMessageBody = async (
	mail: Buffer | OpenMail,
	maxTextBytes: number,
): Promise<ParsedMail> => {
	const open = Buffer.isBuffer(mail) ? openBuffer(mail) : mail;
	const parsed = await parseMail(open, maxTextBytes, {}, keepCalendars);
	const { html, text = "" } = parsed;
	if (!html || text.trim() !== "") return parsed;
	const textOfHtml = madeOf(() => htmlToIndexedText(html));
	return { ...parsed, text: textOfHtml, isTextFromHtml: true };
};
