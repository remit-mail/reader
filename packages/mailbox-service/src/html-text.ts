import { UnrecoverableBodyError } from "@remit/data-ports/errors";
import { compile } from "html-to-text";

/**
 * Deepest nesting that is written out. The converter recurses, and runs out of
 * stack at about 2000; a browser flattens markup at 512.
 */
const MAX_DEPTH = 1000;

/**
 * Most tags of a mail that may be open at once. The parser's work grows with
 * the square of its open tags: 50,000 take 0.2 s and 200,000 take 11 s, on the
 * thread that answers everybody.
 */
const MAX_OPEN_TAGS = 20_000;

/** Empty tags, and those that the next one of their kind closes. */
const NEVER_NESTED =
	/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr|p|li|dt|dd|tr|td|th)$/;

const opensTooManyTags = (html: string): boolean => {
	const openByName = new Map<string, number>();
	let open = 0;
	for (const [, slash, tag] of html.matchAll(/<(\/?)([a-z][^\s/>]*)/gi)) {
		const name = tag.toLowerCase();
		if (NEVER_NESTED.test(name)) continue;
		const openHere = openByName.get(name) ?? 0;
		if (slash && openHere === 0) continue;
		const step = slash ? -1 : 1;
		openByName.set(name, openHere + step);
		open += step;
		if (open > MAX_OPEN_TAGS) return true;
	}
	return false;
};

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];

const convert = compile({
	wordwrap: false,
	// The default, and the no-break space that mails pad their layout with.
	whitespaceCharacters: " \t\r\n\f\u200b\u00a0",
	// The whole document: a mail of several HTML parts is stored as one string,
	// with text outside the first `body`.
	baseElements: { selectors: [] },
	limits: { maxInputLength: undefined, maxDepth: MAX_DEPTH },
	formatters: {
		// The address of a picture is noise, and an embedded one is the picture.
		alternativeText: (element, _walk, builder) => {
			builder.addInline(element.attribs.alt ?? "");
		},
		cell: (element, walk, builder) => {
			walk(element.children, builder);
			builder.addInline(" ");
		},
	},
	selectors: [
		{ selector: "head", format: "skip" },
		{ selector: "title", format: "skip" },
		// The preview line a newsletter hides from the page.
		{ selector: '[style*="display:none"]', format: "skip" },
		{ selector: '[style*="display: none"]', format: "skip" },
		{ selector: "img", format: "alternativeText" },
		{ selector: "a", options: { hideLinkHrefIfSameAsText: true } },
		{
			selector: "tr",
			format: "block",
			options: { leadingLineBreaks: 1, trailingLineBreaks: 1 },
		},
		{ selector: "td", format: "cell" },
		{ selector: "th", format: "cell" },
		...HEADINGS.map((selector) => ({
			selector,
			options: { uppercase: false },
		})),
	],
});

/** The text a person reads in the HTML of a mail, with the address of a link behind it. */
export const htmlToText = (html: string): string => {
	if (opensTooManyTags(html)) {
		throw new UnrecoverableBodyError(
			"The HTML of this message is nested too deeply to make text from it.",
		);
	}
	return convert(html).trim();
};
