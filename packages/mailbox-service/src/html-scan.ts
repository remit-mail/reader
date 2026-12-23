import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";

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

/** The tokenizer keeps its state to itself. */
const stateOf = (tokenizer: Tokenizer): unknown =>
	(tokenizer as unknown as { state: unknown }).state;

const IN_COMMENT = (() => {
	const tokenizer = new Tokenizer({}, {} as TokenizerCallbacks);
	tokenizer.write("<!-- ");
	return stateOf(tokenizer);
})();

export interface HtmlVisitor {
	open: (name: string, attributes: Readonly<Record<string, string>>) => void;
	close: (name: string) => void;
	text: (value: string) => void;
}

/**
 * Where a browser starts or ends a comment and the tokenizer does not: `<!>`,
 * `<!-->`, `<![CDATA[` and `--!>`. The tokenizer reads another mark there, which it
 * ends where a browser does, and which is as long, so that every index holds.
 * `<!--!>` ends an open comment, and starts one when none is open.
 */
const COMMENT_MARK = /<!(?=(?:---?)?>|\[CDATA\[)|(?:<!-?)?--!(?=>)/gi;

/**
 * Tells the visitor of every tag and text of a mail's HTML, in the order they
 * were written, without the text of scripts and styles. One pass that builds no
 * tree. A tag nobody closed is not made up for: the visitor sees what the sender
 * wrote.
 */
export const scanHtml = (html: string, visitor: HtmlVisitor): void => {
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
	let read = 0;
	for (const { 0: mark, index } of html.matchAll(COMMENT_MARK)) {
		tokenizer.write(html.slice(read, index));
		const startsComment =
			mark.startsWith("<!--") && stateOf(tokenizer) !== IN_COMMENT;
		if (mark === "<!") tokenizer.write("<?");
		else if (startsComment) tokenizer.write(mark);
		else tokenizer.write(`${mark.slice(0, -3)} --`);
		read = index + mark.length;
	}
	tokenizer.write(html.slice(read));
	tokenizer.end();
};
