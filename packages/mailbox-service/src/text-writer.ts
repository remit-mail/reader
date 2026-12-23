import { JoinedText } from "./joined-text.js";

const QUOTE_MARK = "> ";

export interface BlockStyle {
	/** The least line breaks in front of the block. */
	before: number;
	/** What its first line starts with. Later lines are indented as far. */
	mark?: string;
	uppercase?: boolean;
	preformatted?: boolean;
	/** Leaves no blank line where the block stands when nothing is in it. */
	collapses?: boolean;
}

interface Block extends Required<BlockStyle> {
	parent: Block | undefined;
	/** The quote this block is in or is itself, undefined outside a quote. */
	quote: Block | undefined;
	started: boolean;
	/** The line breaks that the last block inside it left behind. */
	pending: number;
	/** Written in front of every line but the first. */
	margin: string;
}

/**
 * Lays out a text of nested blocks, line by line. Margins take no more than
 * `marginRoom` characters. Once that is spent, a line keeps one quote mark and
 * loses the rest of its margin, never a word, so the text stays in proportion to
 * what is written.
 */
export class TextWriter {
	private readonly written = new JoinedText();
	private lineBreaks = 0;
	private lineHasWords = false;
	private space = false;
	private readonly whole: Block = {
		started: false,
		before: 0,
		pending: 0,
		mark: "",
		margin: "",
		uppercase: false,
		preformatted: false,
		collapses: false,
		parent: undefined,
		quote: undefined,
	};
	private block = this.whole;

	constructor(
		private readonly whitespace: RegExp,
		private marginRoom: number,
	) {}

	openBlock({
		before,
		mark = "",
		uppercase = false,
		preformatted = false,
		collapses = false,
	}: BlockStyle): void {
		const parent = this.block;
		this.block = {
			parent,
			quote: parent.quote,
			started: false,
			before,
			pending: 0,
			mark,
			margin: this.deeper(parent.margin, " ".repeat(mark.length)),
			uppercase: uppercase || parent.uppercase,
			preformatted: preformatted || parent.preformatted,
			collapses,
		};
	}

	openQuote(before: number): void {
		const { margin } = this.block;
		this.openBlock({ before, mark: QUOTE_MARK });
		this.block.margin = this.deeper(margin, QUOTE_MARK);
		this.block.quote = this.block;
	}

	closeBlock(after: number): void {
		const closed = this.block;
		const { parent } = closed;
		if (!parent) return;
		if (!closed.started && closed.mark !== "") this.start();
		this.block = parent;
		if (closed.started) {
			// A quote ends at its last word.
			if (closed.quote === closed) this.lineBreaks = 0;
		} else {
			if (closed.collapses) return;
			const before = Math.max(parent.pending, closed.before);
			if (parent.started) this.lineBreaks += before;
			else parent.before = before;
		}
		parent.pending = Math.max(closed.pending, after);
	}

	/** Writes the words of a text and answers them, one space apart. */
	text(value: string): string {
		return this.inline(value, this.block.uppercase);
	}

	/** An address keeps its case, in a heading too. */
	address(value: string): void {
		this.inline(value, false);
	}

	addSpace(): void {
		this.space = true;
	}

	/** A text and every quote in it start at their first word. */
	breakLine(): void {
		if (!(this.block.quote ?? this.whole).started) return;
		if (!this.block.started) this.start();
		this.lineBreaks += 1;
	}

	/** A line of `length` dashes, or a short one when the margins took the room. */
	rule(length: number): void {
		this.write(this.margin("-".repeat(length), "---"));
	}

	toString(): string {
		return this.written.toString().trim();
	}

	/** Starts the blocks that nothing was written in yet, from the outside in. */
	private start(): void {
		const starting: Block[] = [];
		let around = this.block;
		while (!around.started && around.parent) {
			const { parent, before } = around;
			if (!parent.started) parent.before = Math.max(parent.pending, before);
			starting.push(around);
			around = parent;
		}
		if (around.started) {
			this.lineBreaks += Math.max(around.pending, starting.at(-1)?.before ?? 0);
		}
		around.started = true;
		around.pending = 0;
		for (const block of starting.reverse()) {
			block.started = true;
			block.pending = 0;
			if (block.mark === "") continue;
			this.breakLines(around);
			this.written.add(block.mark);
			this.lineHasWords = false;
		}
	}

	private inline(value: string, uppercase: boolean): string {
		if (this.block.preformatted) {
			for (const [piece] of value.matchAll(/\r?\n|[^\r\n]+|\r/g)) {
				if (piece.endsWith("\n")) this.breakLine();
				else this.write(piece);
			}
			return value;
		}
		const spaced = value.replace(this.whitespace, " ");
		const from = spaced.startsWith(" ") ? 1 : 0;
		const to = spaced.length - (spaced.endsWith(" ") ? 1 : 0);
		if (from > 0) this.space = true;
		if (from >= to) return "";
		const words = spaced.slice(from, to);
		this.write(uppercase ? words.toUpperCase() : words);
		this.space = to < spaced.length;
		return words;
	}

	private write(words: string): void {
		this.start();
		this.breakLines(this.block);
		if (this.space && this.lineHasWords) this.written.add(" ");
		this.written.add(words);
		this.lineHasWords = true;
		this.space = false;
	}

	private breakLines({ margin, quote }: Block): void {
		if (this.lineBreaks === 0) return;
		for (; this.lineBreaks > 0; this.lineBreaks -= 1) {
			this.written.add("\n");
			this.written.add(this.margin(margin, quote ? QUOTE_MARK : ""));
		}
		this.lineHasWords = false;
	}

	/** A margin there is no room for is never written, so it grows no further. */
	private deeper(margin: string, by: string): string {
		return margin.length > this.marginRoom ? margin : margin + by;
	}

	private margin(full: string, short: string): string {
		if (full.length > this.marginRoom) return short;
		this.marginRoom -= full.length;
		return full;
	}
}
