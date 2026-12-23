import { UnrecoverableBodyError } from "./errors.js";

/** What each kind of character in a text costs in bytes, on top of `any`. */
export interface TextCost {
	any: number;
	/** `<`. */
	tag?: number;
	/** Whitespace inside a tag. */
	attribute?: number;
	/** Whitespace outside a tag, and `&` unless `entity` says otherwise. */
	word?: number;
	entity?: number;
	/** A line break, on top of the whitespace it is. */
	line?: number;
	/** A tab, on top of the whitespace it is. */
	tab?: number;
	/** `"`, `>` and `\`, which HTML or JSON writes longer. */
	escaped?: number;
	control?: number;
}

/** The memory a text takes, by what it is made of. */
export const costOf = (
	text: string,
	{
		any,
		tag = 0,
		attribute = 0,
		word = 0,
		entity = word,
		line = 0,
		tab = 0,
		escaped = 0,
		control = 0,
	}: TextCost,
): number => {
	let cost = text.length * any;
	let inTag = false;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i];
		// Most characters are of no kind, and a mail can have millions.
		if (char > ">" && char !== "\\") continue;
		if (char === '"' || char === ">" || char === "\\") cost += escaped;
		if (char === "<") {
			cost += tag;
			inTag = true;
		} else if (char === ">") inTag = false;
		else if (char === "&") cost += entity;
		else if (char === " " || char === "\n" || char === "\r" || char === "\t") {
			cost += inTag ? attribute : word;
			if (char === "\n" || char === "\r") cost += line;
			else if (char === "\t") cost += tab;
		} else if (char < " ") cost += control;
	}
	return cost;
};

/** Takes memory before it is used, and refuses what is more than there is. */
export type Take = (bytes: number) => void;

const tooLargeToQuote = () =>
	new UnrecoverableBodyError(
		"This message is too large to quote: that takes more memory than there is for it.",
	);

export const memoryOf = (
	bytes: number,
	refusal: () => Error = tooLargeToQuote,
): Take => {
	let left = bytes;
	return (taken) => {
		left -= taken;
		if (left < 0) throw refusal();
	};
};
