import { scanHtml } from "./html-scan.js";
import { type BlockStyle, TextWriter } from "./text-writer.js";

interface Layout {
	/** Whether what the page hides is left out. */
	skipsHidden: boolean;
	/** Whether the addresses of links and the lines across the page are left out. */
	wordsOnly: boolean;
	namesPictures: boolean;
}

/** The no-break space that mails pad their layout with is one too. */
const WHITESPACE = /[ \t\r\n\f\u200b\u00a0]+/g;
const RULE_LENGTH = 40;

/** The margins and rules of a mail may be longer than its HTML when that is short. */
const SHORT_MAIL_MARGINS = 4096;

/** As deep as Chrome and Safari nest a page. What is deeper stands beside it. */
const DEEPEST = 512;

const NEVER_CLOSED =
	/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

const HIDDEN = /display: ?none/;

/** The line breaks in front of a block and behind it. */
const BLOCKS = new Map<string, readonly [before: number, after: number]>([
	["article", [1, 1]],
	["aside", [1, 1]],
	["blockquote", [2, 2]],
	["div", [1, 1]],
	["footer", [1, 1]],
	["form", [1, 1]],
	["h1", [3, 2]],
	["h2", [3, 2]],
	["h3", [3, 2]],
	["h4", [2, 2]],
	["h5", [2, 2]],
	["h6", [2, 2]],
	["header", [1, 1]],
	["hr", [2, 2]],
	["main", [1, 1]],
	["nav", [1, 1]],
	["ol", [2, 2]],
	["p", [2, 2]],
	["pre", [2, 2]],
	["section", [1, 1]],
	["table", [2, 2]],
	["ul", [2, 2]],
]);
const LINE = [1, 1] as const;

/** The elements that end when one of these starts, because nobody closes them. */
const CELLS = ["td", "th"];
const ENDED_BY = new Map([
	["a", ["a"]],
	["li", ["p", "li"]],
	["dd", ["p", "dd", "dt"]],
	["dt", ["p", "dd", "dt"]],
	["td", ["p", ...CELLS]],
	["th", ["p", ...CELLS]],
	["tr", ["p", "tr", ...CELLS]],
	...[
		...BLOCKS.keys(),
		"address",
		"details",
		"dl",
		"fieldset",
		"figcaption",
		"figure",
	].map((name): [string, string[]] => [name, ["p"]]),
]);

const LINES = new Set(["li", "dl", "dd", "dt", "tr", ...CELLS]);
const isInline = (name: string): boolean =>
	!BLOCKS.has(name) && !LINES.has(name);

const ROMAN = Object.entries({
	m: 1000,
	cm: 900,
	d: 500,
	cd: 400,
	c: 100,
	xc: 90,
	l: 50,
	xl: 40,
	x: 10,
	ix: 9,
	v: 5,
	iv: 4,
	i: 1,
});

const roman = (number: number): string => {
	let rest = number;
	let numeral = "";
	for (const [letters, value] of ROMAN) {
		for (; rest >= value; rest -= value) numeral += letters;
	}
	return numeral;
};

const letters = (number: number): string => {
	let name = "";
	for (let rest = number; rest > 0; rest = Math.floor((rest - 1) / 26)) {
		name = String.fromCharCode(97 + ((rest - 1) % 26)) + name;
	}
	return name;
};

/** What a numbered list calls an item. Roman numerals end at 3999. */
const ordinal = (number: number, type: string | undefined): string => {
	const isLettered = /^[ai]$/i.test(type ?? "") && number > 0 && number < 4000;
	if (!isLettered) return String(number);
	const name = type?.toLowerCase() === "a" ? letters(number) : roman(number);
	return type === "a" || type === "i" ? name : name.toUpperCase();
};

interface OpenElement {
	name: string;
	/** The line breaks behind it, when it is a block. */
	after?: number;
	list?: List;
	link?: Link;
}

/** What a list writes in front of its items. */
interface List {
	isNested: boolean;
	/** The number of the next item and how the list writes it, if it counts. */
	next?: number;
	type?: string;
}

interface Link {
	address: string;
	hasWords: boolean;
	/** How much of the address the words spell, undefined once they differ. */
	spelled?: number;
	outer?: Link;
}

const openedList = (
	name: string,
	{ start, type }: Readonly<Record<string, string>>,
	isNested: boolean,
): List => {
	if (name === "ul") return { isNested };
	const first = Number(start || "1");
	return { isNested, next: Number.isSafeInteger(first) ? first : 1, type };
};

const nextMark = (list: List): string => {
	const { isNested, next, type } = list;
	if (next === undefined) return isNested ? "* " : " * ";
	list.next = next + 1;
	return `${isNested ? "" : " "}${ordinal(next, type)}. `;
};

/** The text of HTML, written while it is read. */
const write = (
	html: string,
	layout: Layout,
	onWrite?: (piece: string) => void,
	leftOut = 0,
): string => {
	const writer = new TextWriter(
		WHITESPACE,
		html.length + leftOut + SHORT_MAIL_MARGINS,
		onWrite,
	);
	const open: OpenElement[] = [];
	const openByName = new Map<string, number>();
	let hiddenBy: OpenElement | undefined;
	/** The inline elements of the same name inside it, which close first. */
	let hiddenWithin = 0;
	let link: Link | undefined;
	let inTitle = false;

	const push = (element: OpenElement): void => {
		open.push(element);
		openByName.set(element.name, (openByName.get(element.name) ?? 0) + 1);
	};

	const openBlock = (name: string, after: number, style: BlockStyle): void => {
		writer.openBlock(style);
		push({ name, after });
	};

	const closeLast = (): void => {
		const element = open.pop();
		if (!element) return;
		const { name, after } = element;
		openByName.set(name, (openByName.get(name) ?? 0) - 1);
		if (hiddenBy) {
			if (hiddenBy === element) hiddenBy = undefined;
			else return;
		}
		if (element.link) closeLink(element.link);
		if (after !== undefined) writer.closeBlock(after);
		if (CELLS.includes(name)) writer.addSpace();
	};

	const closeLink = ({ address, hasWords, spelled, outer }: Link): void => {
		link = outer;
		if (outer) {
			outer.hasWords ||= hasWords;
			outer.spelled = undefined;
		}
		if (!hasWords) writer.text(address);
		else if (spelled !== address.length) writer.text(` [${address}]`);
	};

	const openElement = (
		name: string,
		attributes: Readonly<Record<string, string>>,
	): void => {
		const within = open.at(-1);
		const breaks = BLOCKS.get(name);
		if (name === "li" && within?.list) {
			openBlock("li", LINE[1], {
				before: LINE[0],
				mark: nextMark(within.list),
			});
		} else if (name === "blockquote" && breaks) {
			writer.openQuote(breaks[0]);
			push({ name, after: breaks[1] });
		} else if ((name === "ul" || name === "ol") && breaks) {
			const isNested = within?.name === "li";
			const [before, after] = isNested ? LINE : breaks;
			writer.openBlock({ before, collapses: true });
			push({ name, after, list: openedList(name, attributes, isNested) });
		} else if (breaks) {
			openBlock(name, breaks[1], {
				before: breaks[0],
				preformatted: name === "pre",
			});
		} else if (name === "tr") {
			openBlock(name, LINE[1], { before: LINE[0] });
		} else if (name === "a") {
			const address = (attributes.href ?? "").replace(/^mailto:/, "");
			const names =
				!layout.wordsOnly && address !== "" && !address.startsWith("#");
			if (names) link = { address, hasWords: false, spelled: 0, outer: link };
			push({ name, link: names ? link : undefined });
		} else if (LINES.has(name)) {
			push({ name });
		}
	};

	const writeText = (value: string): void => {
		const words = writer.text(value);
		if (words === "" || !link) return;
		link.hasWords = true;
		const { address, spelled } = link;
		link.spelled =
			spelled !== undefined && address.startsWith(words, spelled)
				? spelled + words.length
				: undefined;
	};

	const writePicture = ({ alt = "", src = "" }): void => {
		// A picture inside the mail is its own address.
		const names = layout.namesPictures && src !== "" && !/^data:/i.test(src);
		writeText(names ? `${alt} [${src}]` : alt);
	};

	/** Ends what nobody closed: `<p>one<p>two` holds two paragraphs. */
	const endBefore = (name: string): void => {
		const ended = ENDED_BY.get(name);
		if (!ended) return;
		for (;;) {
			// An inline element does not keep the block around it open.
			let last = open.length - 1;
			while (last >= 0 && !ended.includes(open[last].name)) {
				if (!isInline(open[last].name)) return;
				last -= 1;
			}
			if (last < 0) return;
			while (open.length > last) closeLast();
		}
	};

	scanHtml(html, {
		open: (name, attributes) => {
			const isHidden =
				layout.skipsHidden && HIDDEN.test(attributes.style ?? "");
			if (NEVER_CLOSED.test(name) && (hiddenBy || isHidden)) return;
			inTitle = name === "title";
			endBefore(name);
			if (open.length === DEEPEST) closeLast();
			if (hiddenBy) {
				if (!isInline(name)) push({ name });
				else if (name === hiddenBy.name) hiddenWithin += 1;
			} else if (isHidden) {
				hiddenBy = { name };
				hiddenWithin = 0;
				push(hiddenBy);
			} else if (name === "br") writer.breakLine();
			else if (name === "img") writePicture(attributes);
			else if (name === "hr") {
				openElement(name, attributes);
				if (!layout.wordsOnly) writer.rule(RULE_LENGTH);
				closeLast();
			} else openElement(name, attributes);
		},
		close: (name) => {
			inTitle = false;
			if (hiddenBy?.name === name && hiddenWithin > 0) hiddenWithin -= 1;
			else if (openByName.get(name)) {
				while (open.at(-1)?.name !== name) closeLast();
				closeLast();
			} else if (name === "p" && !hiddenBy) {
				openElement(name, {});
				closeLast();
			} else if (name === "br" && !hiddenBy) writer.breakLine();
		},
		text: (value) => {
			if (!hiddenBy && !inTitle) writeText(value);
		},
	});
	while (open.length > 0) closeLast();
	return writer.toString();
};

/**
 * The text a person reads in the HTML of a mail, with the address of a link behind
 * it. `onWrite` gets every piece of it first, and may throw to stop there.
 * `leftOut` is how many characters of the HTML were left out before, because the
 * margins of the text have room in proportion to the whole of it.
 */
export const htmlToText = (
	html: string,
	onWrite?: (piece: string) => void,
	leftOut?: number,
): string =>
	write(
		html,
		{ skipsHidden: true, wordsOnly: false, namesPictures: false },
		onWrite,
		leftOut,
	);

/** The text that search, filters and the spam check look at. It leaves nothing out. */
export const htmlToIndexedText = (html: string): string =>
	write(html, { skipsHidden: false, wordsOnly: false, namesPictures: true });

/**
 * The text a list of mails shows the start of. A newsletter hides its first line
 * on the page, because it is meant for here.
 */
export const htmlToPreview = (html: string): string =>
	write(html, { skipsHidden: false, wordsOnly: true, namesPictures: false });
