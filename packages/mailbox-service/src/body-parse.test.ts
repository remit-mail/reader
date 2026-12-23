/**
 * The boundary the whole quarantine feature rests on: a message defect is a
 * `BodyParseError`, everything else is not. If this type ever wraps something
 * that is not the parser's refusal, an outage becomes a pile of records saying
 * the user's mail is unreadable — and the cursor moves past it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BodyParseError, parseMessageBody } from "./body-parse.js";

const WELL_FORMED = Buffer.from(
	[
		"From: someone@example.com",
		"Subject: hello",
		"Content-Type: text/plain",
		"",
		"body",
	].join("\r\n"),
);

const leaf = (subtype: string, content: string): string =>
	`Content-Type: text/${subtype}\r\n\r\n${content}`;

const multipart = (subtype: string, ...parts: string[]): string =>
	[
		`Content-Type: multipart/${subtype}; boundary=${subtype}`,
		"",
		...parts.flatMap((part) => [`--${subtype}`, part]),
		`--${subtype}--`,
	].join("\r\n");

const textOf = async (mail: string): Promise<string | undefined> =>
	(await parseMessageBody(Buffer.from(mail))).text;

describe("parseMessageBody", () => {
	it("returns the parsed message when the body is readable", async () => {
		const parsed = await parseMessageBody(WELL_FORMED);
		assert.equal(parsed.subject, "hello");
	});

	it("keeps the plain text as written beside the text of an HTML part", async () => {
		const plain = leaf("plain", "a    b\r\n  See https://example.com/a now.");
		const both = multipart("alternative", plain, leaf("html", "<p>See it</p>"));
		const footer = leaf("html", "<p>Regards</p>");

		for (const written of [plain, both]) {
			assert.equal(
				await textOf(multipart("mixed", written, footer)),
				"a    b\n  See https://example.com/a now.\nRegards",
			);
		}
		assert.equal(
			await textOf(multipart("mixed", footer, plain)),
			"Regards\na    b\n  See https://example.com/a now.",
		);
	});

	it("gives a mail with only HTML the text of that, wherever it is", async () => {
		const html = leaf("html", "<h1>Hello</h1><p>there</p>");
		const blank = multipart("alternative", leaf("plain", " "), html);
		for (const mail of [html, multipart("related", html), blank]) {
			assert.equal(await textOf(mail), "Hello\n\nthere");
		}
	});

	it("writes the pictures of a mail into its HTML", async () => {
		const mail = [
			"Content-Type: multipart/related; boundary=b",
			"",
			"--b",
			"Content-Type: text/html",
			"",
			'<img src="cid:one">',
			"--b",
			"Content-Type: image/png",
			"Content-ID: <one>",
			"Content-Transfer-Encoding: base64",
			"",
			"AAAA",
			"--b--",
		].join("\r\n");

		assert.equal(
			(await parseMessageBody(Buffer.from(mail))).html,
			'<img src="data:image/png;base64,AAAA">',
		);
	});

	it("wraps a parser refusal so the catch site can attribute it", async () => {
		const error = await parseMessageBody(
			// A source the parser has to reject rather than tolerate.
			null as unknown as Buffer,
		).then(
			() => null,
			(err: unknown) => err,
		);

		assert.ok(error instanceof BodyParseError);
		assert.equal(error.name, "BodyParseError");
	});

	it("names an unknown charset, because that defect is identifiable", () => {
		const error = new BodyParseError(new Error("Unknown charset: x-nonesuch"));
		assert.equal(error.failureCode, "UnknownCharset");
	});

	it("refuses to guess a code from parser prose it cannot read", () => {
		const error = new BodyParseError(new Error("something went sideways"));
		assert.equal(error.failureCode, "UnreadableBody");
	});

	it("keeps the parser's own words, which stay on screen and off a report", () => {
		const error = new BodyParseError(new Error("boundary never closed"));
		assert.equal(error.message, "boundary never closed");
	});
});
