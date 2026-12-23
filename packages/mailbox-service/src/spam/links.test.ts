import assert from "node:assert/strict";
import { it } from "node:test";
import { linksOf } from "./links.js";

it("finds the links a browser shows, with the text it shows", () => {
	const link = '<a href="https://example.com/?a=1&amp;b=2">Pay <b>now</b></a>';
	const found = [{ href: "https://example.com/?a=1&b=2", text: "Pay now" }];
	for (const html of [
		link,
		link.replace("</a>", ""),
		`<a>${link}`,
		`<!-- --!>${link}`,
		`<!-- <!--!>${link}`,
		`<!-- <!---!>${link}`,
		`<!-->${link}`,
		`<!--->${link}`,
		`<![CDATA[>${link}`,
	]) {
		assert.deepEqual(
			linksOf(html, "https://example.com/?a=1&b=2"),
			found,
			html,
		);
	}
	for (const comment of [`<!-- ${link} -->`, `<!--!>${link}-->`]) {
		assert.deepEqual(linksOf(comment, ""), [], comment);
	}
});
