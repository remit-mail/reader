/**
 * The boundary the whole quarantine feature rests on: a message defect is a
 * `BodyParseError`, everything else is not. If this type ever wraps something
 * that is not the parser's refusal, an outage becomes a pile of records saying
 * the user's mail is unreadable — and the cursor moves past it.
 */

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { BodyParseError, parseMessageBody } from "./body-parse.js";

const NO_LIMIT = Number.POSITIVE_INFINITY;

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
	(await parseMessageBody(Buffer.from(mail), NO_LIMIT)).text;

describe("parseMessageBody", () => {
	it("returns the parsed message when the body is readable", async () => {
		const parsed = await parseMessageBody(WELL_FORMED, NO_LIMIT);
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

	it("keeps plain text in the HTML of a mail that has both", async () => {
		const mail = multipart(
			"mixed",
			leaf("plain", "Hi,\r\nsee https://example.com/a\r\n\r\nJo"),
			leaf("html", "<i>Footer</i>"),
		);

		assert.equal(
			(await parseMessageBody(Buffer.from(mail), NO_LIMIT)).html,
			'<p>Hi,<br/>see <a href="https://example.com/a">https://example.com/a</a></p><p>Jo</p><br/>\n<i>Footer</i>',
		);
	});

	it("ends every line of a text with a line feed alone", async () => {
		const lines = "one\r\n\r\ntwo \r three\n".repeat(1000);
		const written = lines.replaceAll("\r\n", "\n");

		assert.equal(await textOf(leaf("plain", lines)), written);
		assert.equal(
			(await parseMessageBody(Buffer.from(leaf("html", lines)), NO_LIMIT)).html,
			written,
		);
	});

	it("reads a text in the charset and the format its part names", async () => {
		const plain = (type: string, content: string) =>
			`Content-Type: text/plain; ${type}\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${content}`;

		assert.equal(
			await textOf(plain("charset=iso-8859-1", "caf=E9\r\nno=EBl")),
			"café\nnoël",
		);
		assert.equal(
			await textOf(plain("format=flowed", "one =\r\n\r\ntwo\r\nthree")),
			"one two\nthree",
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
			(await parseMessageBody(Buffer.from(mail), NO_LIMIT)).html,
			'<img src="data:image/png;base64,AAAA">',
		);
	});

	it("reads a mail that ends early, wherever it ends", async () => {
		const forwarded = [
			"Content-Type: message/rfc822",
			"Content-Disposition: inline",
			"",
			leaf("plain", "Lunch?"),
		].join("\r\n");
		const mail = multipart("mixed", forwarded, leaf("plain", "See below"));

		const texts = await Promise.all(
			Array.from(mail, (_, end) => textOf(mail.slice(0, end))),
		);

		assert.equal(texts.length, mail.length);
		assert.match(texts.at(-1) ?? "", /Lunch\?\s+See below/);
	});

	it("wraps a parser refusal so the catch site can attribute it", async () => {
		const headersPastTheBound = `X-Long: ${"a".repeat(1024 * 1024)}`;
		const error = await parseMessageBody(
			Buffer.from(headersPastTheBound),
			NO_LIMIT,
		).then(
			() => null,
			(err: unknown) => err,
		);

		assert.ok(error instanceof BodyParseError);
		assert.equal(error.name, "BodyParseError");
	});

	it("does not blame a mail that cannot be read", async () => {
		const failure = new Error("storage is away");
		const cannotOpen = async () => Promise.reject(failure);
		const breaksOff = () =>
			Readable.from(
				(function* () {
					yield Buffer.from("Subject: hi\r\n\r\nhel");
					throw failure;
				})(),
			);

		for (const open of [cannotOpen, breaksOff]) {
			await assert.rejects(parseMessageBody(open, NO_LIMIT), failure);
		}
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
