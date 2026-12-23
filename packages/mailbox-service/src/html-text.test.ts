import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { htmlToIndexedText, htmlToText } from "./html-text.js";

describe("the text of an HTML mail", () => {
	it("keeps lines, cells, lists, quotes and link addresses apart", () => {
		assert.equal(
			htmlToText(`<html><head><title>T</title><style>p{color:red}</style></head>
				<body><h1>Your Invoice</h1><p>Hello&nbsp;Jo,<br>thanks</p>
				<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>&euro; 4</td></tr></table>
				<ul><li>one</li><li>two</li></ul>
				<p><a href="https://example.com/pay">Pay now</a> or <a href="https://example.com">https://example.com</a></p>
				<blockquote>before</blockquote></body></html>`),
			[
				"Your Invoice",
				"",
				"Hello Jo,",
				"thanks",
				"",
				"Item Price",
				"Tea € 4",
				"",
				" * one",
				" * two",
				"",
				"Pay now [https://example.com/pay] or https://example.com",
				"",
				"> before",
			].join("\n"),
		);
	});

	it("leaves out scripts, hidden text and the address of a picture", () => {
		assert.equal(
			htmlToText(
				'<div style="display:none;max-height:0">Preview</div><script>run()</script><p>Shown <img alt="Logo" src="data:image/png;base64,AAAA"></p>',
			),
			"Shown Logo",
		);
	});

	it("ends a hidden element where the page does when nobody closes it", () => {
		const hidden = 'style="display:none"';
		for (const html of [
			`<p ${hidden}>pre<p>Hello</p>`,
			`<p ${hidden}>pre<b>fix<p>Hello</p>`,
			`<p><span ${hidden}>pre<span>fix</span></span>Hello</p>`,
			`<table><tr><td ${hidden}>pre<td>Hello</table>`,
			`<table><tr ${hidden}><td><p>pre<tr><td>Hello</table>`,
			`<ul><li ${hidden}><p>pre</ul>Hello`,
		]) {
			assert.equal(htmlToText(html), "Hello", html);
		}
	});

	it("keeps the text after the first document of a mail with several", () => {
		assert.equal(
			htmlToText("<html><body><p>one</p></body></html><br/>\n<p>two</p>"),
			"one\n\n\ntwo",
		);
	});

	it("reads a mail whatever its markup", () => {
		for (const nested of ["<b>", "<b></x>", "<b><i></b>"]) {
			assert.equal(htmlToText(`${nested.repeat(200_000)}Hello`), "Hello");
		}
	});

	it("numbers a list the way the page does", () => {
		assert.equal(
			htmlToText(
				'<ol start="3"><li>three<li>four<ul><li>inner</li></ul></ol><ol type="a"><li>first</li></ol><ol type="I" start="4"><li>fourth</li></ol>',
			),
			"3. three\n 4. four\n    * inner\n\n a. first\n\n IV. fourth",
		);
	});
});

describe("the text of an HTML mail for search", () => {
	it("names every address and keeps what the page hides", () => {
		assert.equal(
			htmlToIndexedText(
				'<div style="display:none">Preview</div><h1>News</h1><p><a href="https://example.com/b">Read</a> <img alt="Logo" src="https://example.com/a.png"></p>',
			),
			"Preview\n\n\nNews\n\nRead [https://example.com/b] Logo [https://example.com/a.png]",
		);
	});

	it("gives margins the room of the whole HTML when a part was left out", () => {
		const quote = `${"<blockquote>".repeat(10)}${"word<br>".repeat(1000)}`;
		const picture = "A".repeat(50_000);
		const html = (address: string) => `${quote}<img src="data:,${address}">`;
		const whole = htmlToText(html(picture));

		assert.equal(htmlToText(html(""), undefined, picture.length), whole);
		assert.notEqual(htmlToText(html("")), whole);
	});
});
