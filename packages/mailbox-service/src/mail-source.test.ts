import assert from "node:assert/strict";
import { it } from "node:test";
import { textToHtml } from "./mail-source.js";

it("makes the same HTML of a long text as of a short one", () => {
	const convert = (text: string): string =>
		`<p>${text.trim().replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br/>")}</p>`;
	const long = `${"A line of words\nand another.\n\n\nMore. ".repeat(9000)}\n`;

	for (const text of ["one\ntwo\n\nthree", long, long.replaceAll("\n", " ")]) {
		assert.ok(textToHtml(text, convert) === convert(text));
	}
});
