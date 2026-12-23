import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnrecoverableBodyError } from "./errors.js";
import {
	buildQuotedBlock,
	cleanQuotedHtml,
	type QuotedSourceBody,
	writtenAboveSignature,
} from "./quoted-message.js";

const envelope = {
	subject: "Lunch",
	date: Date.UTC(2026, 5, 24, 9, 14),
	from: [
		{ normalizedEmail: "dana@example.com", displayName: "Dana Whitfield" },
	],
	to: [{ normalizedEmail: "me@example.com", displayName: "Me" }],
	cc: [{ normalizedEmail: "sam@example.com" }],
};
/** More than any mail in these tests takes. */
const MEMORY = 128 * 1024 * 1024;
const UTC = { locale: "en-US", timeZone: "UTC" };
const text = (content: string): QuotedSourceBody => ({ kind: "text", content });
const html = (content: string): QuotedSourceBody => ({ kind: "html", content });
/** ICU puts a narrow no-break space before AM. */
const plainSpaces = (value: string) => value.replace(/\u202f/g, " ");

describe("the quoted original a reply carries", () => {
	it("is indented behind a line that says who wrote it and when", () => {
		const block = buildQuotedBlock(
			"reply",
			envelope,
			text("Thursday?\r\n\r\nI can do 12:30.\r\n"),
			UTC,
			MEMORY,
		);
		assert.equal(
			plainSpaces(block.text),
			"On Jun 24, 2026, 9:14 AM UTC, Dana Whitfield <dana@example.com> wrote:\n> Thursday?\n>\n> I can do 12:30.",
		);
		assert.match(
			block.html,
			/&lt;dana@example\.com&gt; wrote:<\/p><blockquote type="cite"><p>Thursday\?<\/p><p><\/p><p>I can do 12:30\.<\/p><\/blockquote>$/,
		);
	});

	it("names no zone when the caller writes dates in its own", () => {
		assert.doesNotMatch(
			buildQuotedBlock(
				"reply",
				envelope,
				text("x"),
				{ locale: "en-US" },
				MEMORY,
			).text,
			/UTC|GMT/,
		);
	});
});

describe("a signature", () => {
	it("stands under what was written, behind the mark mail clients cut at", () => {
		assert.deepEqual(writtenAboveSignature("Yes.", "Dana\n<Sales>"), {
			text: "Yes.\n\n-- \nDana\n<Sales>",
			html: "<p>Yes.</p><p></p><p>-- </p><p>Dana</p><p>&lt;Sales&gt;</p>",
		});
		assert.equal(writtenAboveSignature("", "Dana").text, "-- \nDana");
	});

	it("leaves no mark when the account has none", () => {
		assert.deepEqual(writtenAboveSignature("Yes.", ""), {
			text: "Yes.",
			html: "<p>Yes.</p>",
		});
	});
});

describe("the original a forward carries", () => {
	it("stands whole under who wrote it, when, about what and to whom", () => {
		const block = buildQuotedBlock(
			"forward",
			envelope,
			text("a < b"),
			UTC,
			MEMORY,
		);
		assert.equal(
			plainSpaces(block.text),
			[
				"---------- Forwarded message ----------",
				"From: Dana Whitfield <dana@example.com>",
				"Date: Jun 24, 2026, 9:14 AM UTC",
				"Subject: Lunch",
				"To: Me <me@example.com>",
				"Cc: sam@example.com",
				"",
				"a < b",
			].join("\n"),
		);
		assert.match(block.html, /<p>Subject: Lunch<\/p>.*<p>a &lt; b<\/p>$/);
		assert.doesNotMatch(block.html, /blockquote/);
	});
});

describe("the memory a quote takes", () => {
	const line = "Thursday at 12:30?";
	for (const [name, original] of [
		["text", (lines: number) => text(`${line}\n`.repeat(lines))],
		["HTML", (lines: number) => html(`<p>${line}</p>`.repeat(lines))],
	] as const) {
		const quote = (lines: number, memoryBytes: number) =>
			buildQuotedBlock("reply", envelope, original(lines), UTC, memoryBytes);

		it(`is in proportion to the mail, for ${name}`, () => {
			const memoryBytes = 1024 * 1024;
			assert.equal(
				quote(500, memoryBytes).text.split(`> ${line}`).length - 1,
				500,
			);
			assert.throws(() => quote(10_000, memoryBytes), UnrecoverableBodyError);
			assert.doesNotThrow(() => quote(10_000, 20 * memoryBytes));
		});
	}

	it("does not grow with the indentation of the HTML", () => {
		const indented = `<p>${line}</p>\n${" ".repeat(40)}`.repeat(500);
		assert.doesNotThrow(() =>
			buildQuotedBlock("reply", envelope, html(indented), UTC, 1024 * 1024),
		);
	});
});

describe("an HTML original", () => {
	it("becomes lines in the text column", () => {
		const block = buildQuotedBlock(
			"reply",
			envelope,
			html("<style>p{}</style><p>First\n <b>one</b>.</p><ul><li>a<li>b</ul>c"),
			UTC,
			MEMORY,
		);
		assert.match(block.text, /wrote:\n> First one\.\n> a\n> b\n>\n> c$/);
	});

	it("keeps structure, language and links, and drops presentation", () => {
		assert.equal(
			cleanQuotedHtml(
				'<html><head><title>t</title></head><body bgcolor="red"><center><p class="x" style="color:red" lang="nl" dir="ltr" onclick="x()">Hoi <font color="red">daar</font></p></center><table><tr><td colspan="2">1</td></tr></table><a href=" https://example.com/?a=1&b=2">x</a></body></html>',
				MEMORY,
			),
			'<p lang="nl" dir="ltr">Hoi daar</p><table><tbody><tr><td colspan="2">1</td></tr></tbody></table><a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">x</a>',
		);
	});

	it("is quoted whole however deep it nests", () => {
		const depth = 20_000;
		const nested = `${"<div><font>".repeat(depth)}a${"</font></div>".repeat(depth)}`;
		const block = buildQuotedBlock(
			"forward",
			envelope,
			html(nested),
			UTC,
			MEMORY,
		);
		assert.ok(
			block.html.endsWith(`${"<div>".repeat(depth)}a${"</div>".repeat(depth)}`),
		);
		assert.match(block.text, /\n\na$/);
	});

	for (const [name, source, expected] of [
		["a script", "a<script>alert(1)</script>b", "ab"],
		["an image", '<img src="https://t.example/p.gif">a', "a"],
		[
			"a link that runs code",
			'<a href="java\nscript:alert(1)">a</a>',
			'<a target="_blank" rel="noopener noreferrer nofollow">a</a>',
		],
		[
			"markup hidden in another namespace",
			'<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
			"<p></p>&quot;&gt;",
		],
		[
			"markup hidden in an attribute",
			'<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
			"<p></p>",
		],
		[
			"markup written out as text",
			"<textarea><b onclick=x>a</textarea>",
			"&lt;b onclick=x&gt;a",
		],
		[
			"a quote breaking out of an attribute",
			"<p lang='\"><script>'>a</p>",
			'<p lang="&quot;&gt;&lt;script&gt;">a</p>',
		],
	] as const) {
		it(`leaves nothing live of ${name}`, () => {
			assert.equal(cleanQuotedHtml(source, MEMORY), expected);
		});
	}
});
