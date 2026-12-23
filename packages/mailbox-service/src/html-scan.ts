import { Tokenizer } from "htmlparser2";

/** The attributes any reader of a mail's HTML asks for. The rest is not kept. */
const READ_ATTRIBUTES = new Set([
	"alt",
	"href",
	"src",
	"start",
	"style",
	"type",
]);

/** How much of a long text the visitor gets at once. */
const TEXT_HELD = 4096;

const CODE = new Set(["script", "style"]);

export interface HtmlVisitor {
	open: (name: string, attributes: Readonly<Record<string, string>>) => void;
	close: (name: string) => void;
	text: (value: string) => void;
}

/**
 * What a browser takes for the start or end of a comment and the tokenizer does
 * not, written so that both agree on where the page goes on.
 */
const COMMENT_MARKS: Readonly<Record<string, string>> = {
	"<!-->": "<!---->",
	"<!--->": "<!---->",
	"--!>": "-->",
	"<!>": "<!---->",
	"<![CDATA[": "<!x",
};
const withPlainComments = (html: string): string =>
	html.replace(
		/<!(?:---?)?>|--!>|<!\[CDATA\[/gi,
		(mark) => COMMENT_MARKS[mark.toUpperCase()],
	);

/**
 * Tells the visitor of every tag and text of a mail's HTML, in the order they
 * were written, without the text of scripts and styles. One pass that builds no
 * tree. A tag nobody closed is not made up for: the visitor sees what the sender
 * wrote.
 */
export const scanHtml = (source: string, visitor: HtmlVisitor): void => {
	const html = withPlainComments(source);
	let name = "";
	let attributes: Record<string, string> = {};
	let attribute = "";
	let value: string[] = [];
	let inCode = false;

	const nameAt = (start: number, end: number): string =>
		html.slice(start, end).toLowerCase();
	const text = (piece: string): void => {
		if (!inCode) visitor.text(piece);
	};
	const opened = (): void => visitor.open(name, attributes);

	const tokenizer = new Tokenizer(
		{ decodeEntities: true },
		{
			onopentagname(start, end) {
				name = nameAt(start, end);
				attributes = {};
				inCode = CODE.has(name);
			},
			onattribname(start, end) {
				attribute = nameAt(start, end);
				value = [];
			},
			onattribdata(start, end) {
				value.push(html.slice(start, end));
			},
			onattribentity(codePoint) {
				value.push(String.fromCodePoint(codePoint));
			},
			onattribend() {
				if (READ_ATTRIBUTES.has(attribute)) {
					attributes[attribute] ??= value.join("");
				}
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
			ontext(start, end) {
				for (let at = start; at < end; at += TEXT_HELD) {
					text(html.slice(at, Math.min(at + TEXT_HELD, end)));
				}
			},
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
