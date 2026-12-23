import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnrecoverableBodyError } from "@remit/data-ports/errors";
import { htmlToText } from "./html-text.js";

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

	it("keeps the text after the first document of a mail with several", () => {
		assert.equal(
			htmlToText("<html><body><p>one</p></body></html><br/>\n<p>two</p>"),
			"one\n\n\ntwo",
		);
	});

	it("refuses markup that would hold the server up", () => {
		for (const nested of ["<b>", "<b></x>", "<b><i></b>"]) {
			assert.throws(
				() => htmlToText(nested.repeat(200_000)),
				UnrecoverableBodyError,
			);
		}
	});
});
