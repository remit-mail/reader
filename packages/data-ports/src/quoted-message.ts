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
} from "parse5";
import { parseCounted } from "./counted-parser.js";
import { costOf, memoryOf, type Take } from "./memory.js";
import { escapeHtml, splitLines, textToHtml } from "./text-html.js";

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

/**
 * Costs in bytes, measured on Node 26. One emoji makes the whole string that
 * holds it two bytes wide, so every character counts as wide.
 */
const COST = {
	/** A character that stays in memory while the next step works. */
	held: 2,
	/** A text or a tag of the cleaned HTML, in its piece and in the whole. */
	written: { any: 4, tag: 12, entity: 16, escaped: 20 },
	/** Plain text becomes a list of lines, once for the text and once for the HTML. */
	plain: { any: 6, tag: 20, line: 100, entity: 24, escaped: 24 },
};

/** The children of `<body>`, or none for a document that has no body. */
const parseBody = (html: string, take: Take): Node[] => {
	const document = parseCounted(html, take);
	const root = document.childNodes
		.filter(dom.isElementNode)
		.find((element) => element.tagName === "html");
	const body = root?.childNodes
		.filter(dom.isElementNode)
		.find((element) => element.tagName === "body");
	return body?.childNodes ?? [];
};

/**
 * Visits every node in the order it was written, with a list of its own instead
 * of recursion: a mail can nest deeper than the call stack goes. `open` answers
 * whether to visit what is inside the element and then `close` it.
 */
const walk = (
	nodes: readonly Node[],
	visitor: {
		text: (value: string) => void;
		open: (element: Element) => boolean;
		close: (element: Element) => void;
	},
): void => {
	const ahead = nodes.map((node) => ({ node, visited: false })).reverse();
	for (let next = ahead.pop(); next; next = ahead.pop()) {
		const { node, visited } = next;
		if (dom.isTextNode(node)) {
			visitor.text(node.value);
			continue;
		}
		if (!dom.isElementNode(node)) continue;
		if (visited) {
			visitor.close(node);
			continue;
		}
		if (!visitor.open(node)) continue;
		ahead.push({ node, visited: true });
		for (const child of [...node.childNodes].reverse()) {
			ahead.push({ node: child, visited: false });
		}
	}
};

const keptAttributes = ({ tagName, attrs }: Element, take: Take): string => {
	const kept = attrs
		.map(({ name, value }) => ({ name, value: value.trim() }))
		.filter(
			({ name, value }) =>
				KEPT_ATTRIBUTES.has(name) ||
				(tagName === "a" && name === "href" && LINK_SCHEMES.test(value)),
		)
		.map(({ name, value }) => {
			take(costOf(value, COST.written));
			return ` ${name}="${escapeHtml(value)}"`;
		})
		.join("");
	return tagName === "a" ? `${kept}${LINK_ATTRIBUTES}` : kept;
};

/**
 * Mail HTML from outside, made fit to leave inside a message of one's own.
 * Written out from the lists above, never copied from the source, so nothing
 * the sender wrote reaches the quote as markup unless it is named there.
 */
export const cleanQuotedHtml = (html: string, memoryBytes: number): string => {
	const take = memoryOf(memoryBytes);
	const written: string[] = [];
	// Every list of attributes is written out once.
	const startTags = new Map<Element["attrs"], string>();
	const startTagOf = (element: Element): string => {
		const known = startTags.get(element.attrs);
		if (known !== undefined) return known;
		const tag = `<${element.tagName}${keptAttributes(element, take)}>`;
		if (element.attrs.length > 0) startTags.set(element.attrs, tag);
		return tag;
	};
	walk(parseBody(html, take), {
		text: (value) => {
			take(costOf(value, COST.written));
			written.push(escapeHtml(value));
		},
		open: (element) => {
			const { tagName } = element;
			if (DROPPED_TAGS.has(tagName)) return false;
			if (KEPT_TAGS.has(tagName)) {
				const tag = startTagOf(element);
				take(tag.length * COST.written.any);
				written.push(tag);
			}
			return !VOID_TAGS.has(tagName);
		},
		close: ({ tagName }) => {
			if (KEPT_TAGS.has(tagName)) written.push(`</${tagName}>`);
		},
	});
	return written.join("");
};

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

/**
 * `html` has been through `cleanQuotedHtml`: every element left holds text, and
 * no attribute holds a `>`. The text needs none of them, so none is parsed.
 */
const cleanHtmlToText = (html: string, memoryBytes: number): string => {
	const lines: string[] = [];
	let line = "";

	const endLine = (): void => {
		lines.push(line.trim());
		line = "";
	};

	const bare = html.replace(/<(\w+) [^>]*>/g, "<$1>");
	walk(parseBody(bare, memoryOf(memoryBytes)), {
		text: (value) => {
			line += value.replace(/\s+/g, " ");
		},
		open: ({ tagName }) => {
			if (LINE_BREAKING_TAGS.has(tagName) && line !== "") endLine();
			return true;
		},
		close: ({ tagName }) => {
			if (LINE_BREAKING_TAGS.has(tagName)) endLine();
		},
	});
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

const quotedBody = (
	body: QuotedSourceBody,
	memoryBytes: number,
): QuotedBlock => {
	const free = memoryBytes - body.content.length * COST.held;
	if (body.kind === "text") {
		memoryOf(free)(costOf(body.content, COST.plain));
		const text = splitLines(body.content.trim()).join("\n");
		return { text, html: textToHtml(text) };
	}
	const html = cleanQuotedHtml(body.content, free);
	return {
		text: cleanHtmlToText(html, free - html.length * COST.held),
		html,
	};
};

/**
 * A reply indents the original behind an attribution line; a forward passes it
 * on whole under the header block, because a forward is the original message
 * rather than a passage cited from it.
 *
 * Throws `UnrecoverableBodyError`, a 422, for an original that takes more than
 * `memoryBytes` to quote.
 */
export const buildQuotedBlock = (
	kind: QuoteKind,
	envelope: QuotedEnvelope,
	body: QuotedSourceBody,
	dateStyle: QuotedDateStyle,
	memoryBytes: number,
): QuotedBlock => {
	const { text, html } = quotedBody(body, memoryBytes);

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
