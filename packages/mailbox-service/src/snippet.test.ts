import assert from "node:assert";
import { describe, it } from "node:test";
import {
	extractSearchText,
	extractSnippetFromEmail,
	generateSnippet,
	removeQuotedContent,
} from "./snippet.js";

describe("removeQuotedContent", () => {
	it("removes content after > quote marker", () => {
		const text = "Hello\nWorld\n> quoted line\nmore quoted";
		assert.strictEqual(removeQuotedContent(text), "Hello\nWorld");
	});

	it("removes content after 'On ... wrote:' pattern", () => {
		const text = "Hello\nOn Monday, John wrote:\nQuoted content";
		assert.strictEqual(removeQuotedContent(text), "Hello");
	});

	it("removes content after original message separator", () => {
		const text = "Hello\n--- Original Message ---\nQuoted content";
		assert.strictEqual(removeQuotedContent(text), "Hello");
	});

	it("removes content after Outlook underline separator", () => {
		const text = "Hello\n___\nQuoted content";
		assert.strictEqual(removeQuotedContent(text), "Hello");
	});

	it("removes content after Outlook forward header", () => {
		const text = "Hello\nFrom: John Sent: Today To: Jane\nQuoted content";
		assert.strictEqual(removeQuotedContent(text), "Hello");
	});

	it("keeps a line that names no receiver after the date", () => {
		const text = "Hello\nFrom: John To: Jane Sent: Today\nMore";
		assert.strictEqual(removeQuotedContent(text), text);
	});

	it("returns full text when no quote markers", () => {
		const text = "Hello\nWorld\nNo quotes here";
		assert.strictEqual(removeQuotedContent(text), text);
	});
});

describe("generateSnippet", () => {
	it("generates snippet from text", () => {
		const text = "Hello, this is a test message.";
		assert.strictEqual(generateSnippet(text), text);
	});

	it("removes quoted content", () => {
		const text = "Hello\n> quoted line";
		assert.strictEqual(generateSnippet(text), "Hello");
	});

	it("normalizes whitespace", () => {
		const text = "Hello   world\n\nmultiple  spaces";
		assert.strictEqual(generateSnippet(text), "Hello world multiple spaces");
	});

	it("truncates long text at word boundary", () => {
		const text = "The quick brown fox jumps over the lazy dog repeatedly";
		const result = generateSnippet(text, 30);
		assert.ok(result.length <= 30);
		assert.ok(result.endsWith("..."));
	});

	it("truncates single long word", () => {
		const text = "supercalifragilisticexpialidocious";
		const result = generateSnippet(text, 20);
		assert.ok(result.endsWith("..."));
		// When no word boundary found, truncates at maxLength-1 + "..."
		// so result is at most maxLength + 2 (for the extra chars in "...")
		assert.ok(result.length <= 22);
	});
});

describe("extractSearchText", () => {
	const CAP = 524288;

	it("cuts back to the last word boundary without an ellipsis", () => {
		const head = `${"a".repeat(CAP - 3)} bb`;
		assert.strictEqual(
			extractSearchText({ text: `${head}cc dd` }),
			"a".repeat(CAP - 3),
		);
	});

	it("keeps a word that ends exactly at the cap", () => {
		const head = `${"a".repeat(CAP - 3)} bb`;
		assert.strictEqual(extractSearchText({ text: `${head} cc` }), head);
	});

	it("cuts a first word longer than the cap at the cap", () => {
		assert.strictEqual(
			extractSearchText({ text: "a".repeat(CAP + 10) }).length,
			CAP,
		);
	});

	it("drops quoted replies and collapses whitespace", () => {
		assert.strictEqual(
			extractSearchText({
				text: "New  text\n\nhere\n> old reply",
			}),
			"New text here",
		);
	});
});

describe("extractSnippetFromEmail", () => {
	it("prefers plain text over HTML", () => {
		const result = extractSnippetFromEmail("Plain text", "<p>HTML</p>");
		assert.strictEqual(result, "Plain text");
	});

	it("falls back to HTML when no plain text", () => {
		const result = extractSnippetFromEmail(undefined, "<p>HTML content</p>");
		assert.ok(result.includes("HTML content"));
	});

	it("shows the hidden first line of a newsletter, and no addresses", () => {
		assert.strictEqual(
			extractSnippetFromEmail(
				undefined,
				'<div style="display:none">This week</div><a href="https://example.com"><img src="https://example.com/a.png" alt="Logo"></a><p>Hello</p>',
			),
			"This week Logo Hello",
		);
	});

	it("strips HTML tags", () => {
		const result = extractSnippetFromEmail(
			undefined,
			"<p><strong>Bold</strong> text</p>",
		);
		assert.ok(!result.includes("<"));
		assert.ok(!result.includes(">"));
		assert.ok(result.includes("Bold"));
		assert.ok(result.includes("text"));
	});

	it("removes script and style tags", () => {
		const html = "<style>body{}</style><script>alert(1)</script><p>Content</p>";
		const result = extractSnippetFromEmail(undefined, html);
		assert.ok(!result.includes("body"));
		assert.ok(!result.includes("alert"));
		assert.ok(result.includes("Content"));
	});

	it("decodes HTML entities", () => {
		const html = "<p>&amp; &lt; &gt; &quot; &nbsp;</p>";
		const result = extractSnippetFromEmail(undefined, html);
		assert.ok(result.includes("&"));
		assert.ok(result.includes("<"));
		assert.ok(result.includes(">"));
		assert.ok(result.includes('"'));
	});

	it("returns empty string when no content", () => {
		const result = extractSnippetFromEmail(undefined, undefined);
		assert.strictEqual(result, "");
	});
});
