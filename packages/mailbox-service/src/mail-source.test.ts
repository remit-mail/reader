import assert from "node:assert/strict";
import { once } from "node:events";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import { MailParser } from "mailparser";
import { BodyParseError, parseMail, parseMessageBody } from "./body-parse.js";
import { MailSource, openBuffer, textToHtml } from "./mail-source.js";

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
		Readable.from([Buffer.from("Content-Type: text/plain\r\n\r\none\r\ntwo")]),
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
		openBuffer(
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
		),
	);

	assert.match(String(html), /mailto:carol@example\.com/);
});

const PICTURE = Buffer.from("not really a picture");
const HTML = 'Content-Type: text/html\r\n\r\n<img src="cid:logo">';
const LOGO = [
	"Content-Type: image/png",
	"Content-ID: <logo>",
	"Content-Transfer-Encoding: base64",
	"",
	PICTURE.toString("base64"),
].join("\r\n");
const FILE =
	"Content-Type: application/pdf\r\nContent-Disposition: attachment\r\n\r\nin the file";

const mailOf = (...parts: string[]) =>
	openBuffer(
		Buffer.from(
			[
				"From: dana@example.com",
				'Content-Type: multipart/related; boundary="b"',
				"",
				...parts.map((part) => `--b\r\n${part}`),
				"--b--",
				"",
			].join("\r\n"),
		),
	);

describe("the files of a mail", () => {
	it("come by one at a time, and the parsed mail has their size but not their content", async () => {
		const taken: string[] = [];
		const { attachments } = await parseMail(
			mailOf(HTML, LOGO, FILE),
			{},
			async (_file, content, at) => {
				taken.push(`${at} ${await buffer(content)}`);
				return undefined;
			},
		);

		assert.deepEqual(taken, [`0 ${PICTURE}`, "1 in the file"]);
		assert.deepEqual(
			attachments.map(({ size, content }) => [size, content.length]),
			[
				[PICTURE.length, 0],
				["in the file".length, 0],
			],
		);
	});

	it("have their size when nothing reads them", async () => {
		const { attachments } = await parseMail(mailOf(HTML, LOGO, FILE));

		assert.deepEqual(
			attachments.map(({ size }) => size),
			[PICTURE.length, "in the file".length],
		);
	});

	for (const [when, parts] of [
		["after", [HTML, LOGO]],
		["before", [LOGO, HTML]],
	] as const) {
		it(`are written into the HTML that shows them when they come ${when} it`, async () => {
			const { html } = await parseMail(mailOf(...parts));

			assert.equal(
				html,
				`<img src="data:image/png;base64,${PICTURE.toString("base64")}">`,
			);
		});
	}

	it("keep an invitation for the calendar", async () => {
		const invitation = "BEGIN:VCALENDAR\r\nEND:VCALENDAR";
		const mail = `Content-Type: text/calendar\r\n\r\n${invitation}`;
		const { attachments } = await parseMessageBody(Buffer.from(mail));

		assert.equal(attachments[0]?.content.toString(), invitation);
	});
});

it("reads a mail that ends in the headers of a file", async () => {
	const mail =
		'Subject: half\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: ';

	assert.equal((await parseMessageBody(Buffer.from(mail))).subject, "half");
});

describe("a read that breaks off", () => {
	const broken = new Error("the storage went away");

	it("is no fault of the mail", async () => {
		const open = () =>
			Readable.from(
				(async function* () {
					yield Buffer.from("Subject: half\r\n\r\nthe first ");
					throw broken;
				})(),
			);

		await assert.rejects(parseMail(open), (error) => error === broken);
	});

	it("ends with the error of the file that could not be stored", async () => {
		const taken: number[] = [];
		await assert.rejects(
			parseMail(mailOf(FILE, FILE), {}, async (_file, _content, at) => {
				taken.push(at);
				throw broken;
			}),
			(error) => error === broken && !(error instanceof BodyParseError),
		);
		assert.deepEqual(taken, [0]);
	});

	it("does not wait for the rest of the mail once a file could not be stored", async () => {
		const start = await buffer(await mailOf(FILE, "x".repeat(200_000))());
		const halted = new Readable({ read: () => {} });
		halted.push(start);

		await assert.rejects(
			parseMail(
				() => halted,
				{},
				() => Promise.reject(broken),
			),
			(error) => error === broken,
		);
		assert.ok(halted.destroyed);
	});
});
