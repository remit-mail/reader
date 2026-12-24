import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { MailParser } from "mailparser";
import { parseMail } from "./body-parse.js";
import { MailSource, textToHtml } from "./mail-source.js";

it("makes the same HTML of a long text as mailparser makes of the whole", () => {
	const parser = new MailParser() as unknown as {
		textToHtml: (text: string) => string;
	};
	const convert = (text: string): string => parser.textToHtml(text);
	const long = `${"A line of words\nand another.\n\n\nMore. ".repeat(9000)}\n`;
	const marked = "See https://example.com/a?b=1&c \n<b>now</b>\n".repeat(4000);

	for (const text of [
		"one\ntwo\n\nthree",
		long,
		long.replaceAll("\n", " "),
		marked,
		`a${"😀".repeat(40_000)}`,
	]) {
		assert.ok(textToHtml(text, convert) === convert(text), text.slice(0, 40));
	}
});

it("reads the text of a part in place of mailparser", async () => {
	const source = new MailSource(
		Buffer.from("Content-Type: text/plain\r\n\r\none\r\ntwo"),
	);
	const parser = source.pipe(new MailParser());
	assert.ok(source.parser);
	const { createNode } = source.parser;
	const readByMailparser: unknown[] = [];
	source.parser.createNode = (part) =>
		new Proxy(createNode(part), {
			set(target, key, value) {
				if (key === "textContent") readByMailparser.push(value);
				return Reflect.set(target, key, value);
			},
		});

	await once(parser.resume(), "end");

	assert.deepEqual(readByMailparser, [""]);
	assert.equal(source.parser.tree.textContent, "one\ntwo");
});

it("keeps the addresses above a message forwarded inside a mail", async () => {
	const { html } = await parseMail(
		Buffer.from(
			[
				"From: dana@example.com",
				"Content-Type: message/rfc822",
				"Content-Disposition: inline",
				"",
				"From: Carol <carol@example.com>",
				"Content-Type: text/html",
				"",
				"<p>Lunch?</p>",
			].join("\r\n"),
		),
	);

	assert.match(String(html), /mailto:carol@example\.com/);
});
