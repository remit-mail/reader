/**
 * parse5, counting the memory it takes while it takes it. The source does not
 * tell: what is made of it depends on where in the document it stands.
 */
import {
	type DefaultTreeAdapterMap,
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter as dom,
	Parser,
	type ParserOptions,
	Tokenizer,
} from "parse5";
import type { Take } from "./memory.js";

/** Bytes, measured on Node 26. */
const COST = {
	/** A character of the source, in the text or the attribute it ends up in. */
	character: 2,
	/** A run of text, a value, a tag, an entity: each is a few objects. */
	piece: 60,
	/** An attribute, on top of the pieces it is made of. */
	attribute: 70,
	/** A character of the name of a tag, an attribute or a doctype. */
	name: 32,
	element: 300,
};
/** A name up to this length is part of its piece. */
const SHORT_NAME = 12;

const TAG_NAME_END = /[\t\n\f\r />]/g;
const ATTRIBUTE_NAME_END = /[\t\n\f\r />=]/g;
const DOCTYPE_END = />/g;

class CountingTokenizer extends Tokenizer {
	readonly #take: Take;

	constructor(parser: Parser<DefaultTreeAdapterMap>, take: Take) {
		super(parser.options, parser);
		this.#take = take;
	}

	/** Pays for the name that starts here, which ends at the first `end`. */
	#takeName(end: RegExp): void {
		const { html, pos } = this.preprocessor;
		end.lastIndex = pos + 1;
		const length = (end.exec(html)?.index ?? html.length) - pos;
		if (length > SHORT_NAME) this.#take(length * COST.name);
	}

	/** Everything the tokenizer makes comes through here at least once. */
	protected override _flushRun(text: string): void {
		this.#take(COST.piece);
		super._flushRun(text);
	}

	protected override _createStartTagToken(): void {
		this.#takeName(TAG_NAME_END);
		super._createStartTagToken();
	}

	protected override _createEndTagToken(): void {
		this.#takeName(TAG_NAME_END);
		super._createEndTagToken();
	}

	protected override _createDoctypeToken(name: string | null): void {
		this.#takeName(DOCTYPE_END);
		super._createDoctypeToken(name);
	}

	protected override _createAttr(firstCharacter: string): void {
		this.#take(COST.attribute);
		this.#takeName(ATTRIBUTE_NAME_END);
		super._createAttr(firstCharacter);
	}
}

export const parseCounted = (
	html: string,
	take: Take,
): DefaultTreeAdapterTypes.Document => {
	take(html.length * COST.character);
	const options: ParserOptions<DefaultTreeAdapterMap> = {
		scriptingEnabled: false,
		treeAdapter: {
			...dom,
			createElement: (...made) => {
				take(COST.element);
				return dom.createElement(...made);
			},
		},
	};
	const parser = new Parser(options);
	parser.tokenizer = new CountingTokenizer(parser, take);
	parser.tokenizer.write(html, true);
	return parser.document;
};
