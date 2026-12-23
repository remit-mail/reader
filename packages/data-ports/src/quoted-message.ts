/**
 * The original as a reply or a forward carries it. One set of rules for every
 * surface that writes mail, so an answer looks the same wherever it was made.
 *
 * Runs in a browser, on Node and on Workers: the HTML goes through a parser
 * that needs no DOM and builds the tree a browser would.
 */
import {
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter as dom,
	parse,
} from "parse5";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** Whether the original is being answered or passed on. */
export type QuoteKind = "reply" | "forward";

/** The message being quoted, in both the representations a send carries. */
export interface QuotedBlock {
	text: string;
	html: string;
}

/**
 * The original's body as it is stored: one part, either HTML or plain text,
 * never both. The other representation is derived here, because a message goes
 * out with both. The HTML is what the sender wrote; it is cleaned here.
 */
export type QuotedSourceBody =
	| { kind: "text"; content: string }
	| { kind: "html"; content: string };

export interface QuotedAddress {
	displayName?: string;
	normalizedEmail: string;
}

export interface QuotedEnvelope {
	date: number;
	subject?: string;
	from: readonly QuotedAddress[];
	to: readonly QuotedAddress[];
	cc: readonly QuotedAddress[];
}

/**
 * How the date of the original is written. A browser knows the person's locale
 * and zone and leaves `timeZone` out. A server knows neither, so it names a zone
 * and the date says which one.
 */
export interface QuotedDateStyle {
	locale: string;
	timeZone?: string;
}

const escapeHtml = (text: string): string =>
	text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

const splitLines = (text: string): string[] => text.split(/\r?\n/);

export const textToHtml = (text: string): string =>
	splitLines(text)
		.map((line) => `<p>${escapeHtml(line)}</p>`)
		.join("");

/**
 * What a quote keeps. It leaves under the person's own name and has to survive
 * the cleaner of every receiving client, so it keeps structure and drops
 * presentation. Any other element gives way to its content.
 */
const KEPT_TAGS = new Set([
	"p",
	"br",
	"div",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"strong",
	"b",
	"em",
	"i",
	"u",
	"s",
	"ul",
	"ol",
	"li",
	"blockquote",
	"pre",
	"code",
	"hr",
	"table",
	"thead",
	"tbody",
	"tr",
	"th",
	"td",
	"a",
]);

/** `lang` and `dir` are structure: a screen reader reads the language off them. */
const KEPT_ATTRIBUTES = new Set(["colspan", "rowspan", "lang", "dir"]);

const VOID_TAGS = new Set(["br", "hr"]);

/**
 * Elements whose content goes with them: it is code, or a fallback nobody was
 * shown. An image goes too, because loading one tells the sender when the reply
 * was opened.
 */
const DROPPED_TAGS = new Set([
	"audio",
	"colgroup",
	"iframe",
	"img",
	"math",
	"noembed",
	"noframes",
	"noscript",
	"plaintext",
	"script",
	"style",
	"svg",
	"template",
	"title",
	"video",
	"xmp",
]);

const LINK_SCHEMES = /^(?:https?:|mailto:)/i;

/** A quoted link never navigates the window that shows the quote. */
const LINK_ATTRIBUTES = ' target="_blank" rel="noopener noreferrer nofollow"';

/** The children of `<body>`, or none for a document that has no body. */
const parseBody = (html: string): Node[] => {
	const document = parse(html, { scriptingEnabled: false });
	const root = document.childNodes
		.filter(dom.isElementNode)
		.find((element) => element.tagName === "html");
	const body = root?.childNodes
		.filter(dom.isElementNode)
		.find((element) => element.tagName === "body");
	return body?.childNodes ?? [];
};

const keptAttributes = ({ tagName, attrs }: Element): string => {
	const kept = attrs
		.map(({ name, value }) => ({ name, value: value.trim() }))
		.filter(
			({ name, value }) =>
				KEPT_ATTRIBUTES.has(name) ||
				(tagName === "a" && name === "href" && LINK_SCHEMES.test(value)),
		)
		.map(({ name, value }) => ` ${name}="${escapeHtml(value)}"`)
		.join("");
	return tagName === "a" ? `${kept}${LINK_ATTRIBUTES}` : kept;
};

/**
 * Written out from the lists above, never copied from the source, so nothing
 * the sender wrote reaches the quote as markup unless it is named there.
 */
const cleanNode = (node: Node): string => {
	if (dom.isTextNode(node)) return escapeHtml(node.value);
	if (!dom.isElementNode(node) || DROPPED_TAGS.has(node.tagName)) return "";
	const content = node.childNodes.map(cleanNode).join("");
	if (!KEPT_TAGS.has(node.tagName)) return content;
	const open = `<${node.tagName}${keptAttributes(node)}>`;
	return VOID_TAGS.has(node.tagName)
		? open
		: `${open}${content}</${node.tagName}>`;
};

/** Mail HTML from outside, made fit to leave inside a message of one's own. */
export const cleanQuotedHtml = (html: string): string =>
	parseBody(html).map(cleanNode).join("");

/**
 * Elements that end the line they are on. Everything else is inline and runs
 * into its neighbours.
 */
const LINE_BREAKING_TAGS = new Set([
	"blockquote",
	"br",
	"div",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hr",
	"li",
	"ol",
	"p",
	"pre",
	"table",
	"tr",
	"ul",
]);

/** `html` has been through `cleanQuotedHtml`: every element left holds text. */
const cleanHtmlToText = (html: string): string => {
	const lines: string[] = [];
	let line = "";

	const endLine = (): void => {
		lines.push(line.trim());
		line = "";
	};

	const visit = (node: Node): void => {
		if (dom.isTextNode(node)) {
			line += node.value.replace(/\s+/g, " ");
			return;
		}
		if (!dom.isElementNode(node)) return;
		const breaks = LINE_BREAKING_TAGS.has(node.tagName);
		if (breaks && line !== "") endLine();
		for (const child of node.childNodes) visit(child);
		if (breaks) endLine();
	};

	for (const node of parseBody(html)) visit(node);
	if (line !== "") endLine();
	return lines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
};

const addressLabel = (address: QuotedAddress): string =>
	address.displayName
		? `${address.displayName} <${address.normalizedEmail}>`
		: address.normalizedEmail;

const addressList = (addresses: readonly QuotedAddress[]): string =>
	addresses.map(addressLabel).join(", ");

/**
 * An absolute date, because the attribution outlives the moment it was written:
 * "Yesterday" would reach a recipient about a day that no longer is.
 */
const quotedDate = (
	date: number,
	{ locale, timeZone }: QuotedDateStyle,
): string => {
	if (!Number.isFinite(date)) return "";
	return new Intl.DateTimeFormat(locale, {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		...(timeZone && { timeZone, timeZoneName: "short" }),
	}).format(date);
};

/** The form the snippet and the search text both recognise as a quote. */
const attributionLine = (
	envelope: QuotedEnvelope,
	dateStyle: QuotedDateStyle,
): string => {
	const who = addressList(envelope.from) || "the sender";
	const when = quotedDate(envelope.date, dateStyle);
	return when ? `On ${when}, ${who} wrote:` : `${who} wrote:`;
};

const FORWARD_RULE = "---------- Forwarded message ----------";

const forwardHeader = (
	envelope: QuotedEnvelope,
	dateStyle: QuotedDateStyle,
): string => {
	const lines = [
		FORWARD_RULE,
		`From: ${addressList(envelope.from)}`,
		`Date: ${quotedDate(envelope.date, dateStyle)}`,
		`Subject: ${envelope.subject ?? ""}`,
		`To: ${addressList(envelope.to)}`,
	];
	if (envelope.cc.length > 0) lines.push(`Cc: ${addressList(envelope.cc)}`);
	return lines.join("\n");
};

const quotePrefixed = (text: string): string =>
	text
		.split("\n")
		.map((line) => (line === "" ? ">" : `> ${line}`))
		.join("\n");

const quotedBody = (body: QuotedSourceBody): QuotedBlock => {
	if (body.kind === "text") {
		const text = splitLines(body.content.trim()).join("\n");
		return { text, html: textToHtml(text) };
	}
	const html = cleanQuotedHtml(body.content);
	return { text: cleanHtmlToText(html), html };
};

/**
 * A reply indents the original behind an attribution line; a forward passes it
 * on whole under the header block, because a forward is the original message
 * rather than a passage cited from it.
 */
export const buildQuotedBlock = (
	kind: QuoteKind,
	envelope: QuotedEnvelope,
	body: QuotedSourceBody,
	dateStyle: QuotedDateStyle,
): QuotedBlock => {
	const { text, html } = quotedBody(body);

	if (kind === "forward") {
		const header = forwardHeader(envelope, dateStyle);
		return {
			text: `${header}\n\n${text}`,
			html: `${textToHtml(header)}${html}`,
		};
	}

	const attribution = attributionLine(envelope, dateStyle);
	return {
		text: `${attribution}\n${quotePrefixed(text)}`,
		html: `<p>${escapeHtml(attribution)}</p><blockquote type="cite">${html}</blockquote>`,
	};
};

/**
 * What the person wrote, with the account's signature under it, as the app opens
 * a new message with it.
 */
export const writtenAboveSignature = (
	written: string,
	signature: string,
): QuotedBlock => {
	const html = written === "" ? "" : textToHtml(written);
	if (signature === "") return { text: written, html };
	const signed = `-- \n${signature}`;
	return {
		text: written === "" ? signed : `${written}\n\n${signed}`,
		html: `${html}<p></p>${textToHtml(signed)}`,
	};
};

/** The text column of a message: what the person wrote, and the quote under it. */
export const textAboveQuote = (written: string, quoted: string): string =>
	written === "" ? quoted : `${written}\n\n${quoted}`;
