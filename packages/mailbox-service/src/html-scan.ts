import { Tokenizer } from "htmlparser2";
import { JoinedText } from "./joined-text.js";

/** The attributes any reader of a mail's HTML asks for. The rest is not kept. */
const READ_ATTRIBUTES = new Set([
	"alt",
	"href",
	"src",
	"start",
	"style",
	"type",
]);

const CODE = new Set(["script", "style"]);

export interface HtmlVisitor {
	open: (name: string, attributes: Readonly<Record<string, string>>) => void;
	close: (name: string) => void;
	text: (value: string) => void;
}

/**
 * Tells the visitor of every tag and text of a mail's HTML, in the order they
 * were written, without the text of scripts and styles. One pass that builds no
 * tree. A tag nobody closed is not made up for: the visitor sees what the sender
 * wrote.
 */
export const scanHtml = (
	html: string,
	visitor: HtmlVisitor,
	{ decodeEntities }: { decodeEntities: boolean },
): void => {
	let name = "";
	let attributes: Record<string, string> = {};
	let attribute = "";
	let value = "";
	let inCode = false;

	const nameAt = (start: number, end: number): string =>
		html.slice(start, end).toLowerCase();
	const text = (piece: string): void => {
		if (!inCode) visitor.text(piece);
	};
	const opened = (): void => visitor.open(name, attributes);

	const tokenizer = new Tokenizer(
		{ decodeEntities },
		{
			onopentagname(start, end) {
				name = nameAt(start, end);
				attributes = {};
				inCode = CODE.has(name);
			},
			onattribname(start, end) {
				attribute = nameAt(start, end);
				value = "";
			},
			onattribdata(start, end) {
				value += html.slice(start, end);
			},
			onattribentity(codePoint) {
				value += String.fromCodePoint(codePoint);
			},
			onattribend() {
				if (READ_ATTRIBUTES.has(attribute)) attributes[attribute] ??= value;
			},
			onopentagend: opened,
			onselfclosingtag() {
				inCode = false;
				opened();
			},
			onclosetag(start, end) {
				inCode = false;
				visitor.close(nameAt(start, end));
			},
			ontext: (start, end) => text(html.slice(start, end)),
			ontextentity: (codePoint) => text(String.fromCodePoint(codePoint)),
			oncdata() {},
			oncomment() {},
			ondeclaration() {},
			onprocessinginstruction() {},
			onend() {},
		},
	);
	tokenizer.write(html);
	tokenizer.end();
};

/** The text between the tags, entities as written, with a space for every tag. */
export const withoutTags = (html: string): string => {
	const text = new JoinedText();
	const separate = (): void => text.add(" ");
	scanHtml(
		html,
		{ open: separate, close: separate, text: (value) => text.add(value) },
		{ decodeEntities: false },
	);
	return text.toString();
};
