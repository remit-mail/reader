import assert from "node:assert/strict";
import { once } from "node:events";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, it } from "node:test";
import { MailParser } from "mailparser";
import { BodyParseError, parseMail, parseMessageBody } from "./body-parse.js";
import { MailSource, openBuffer, textToHtml } from "./mail-source.js";

const NO_LIMIT = Number.POSITIVE_INFINITY;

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
		NO_LIMIT,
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
		NO_LIMIT,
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
			NO_LIMIT,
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
		const { attachments } = await parseMail(mailOf(HTML, LOGO, FILE), NO_LIMIT);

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
			const { html } = await parseMail(mailOf(...parts), NO_LIMIT);

			assert.equal(
				html,
				`<img src="data:image/png;base64,${PICTURE.toString("base64")}">`,
			);
		});
	}

	it("keep an invitation for the calendar", async () => {
		const invitation = "BEGIN:VCALENDAR\r\nEND:VCALENDAR";
		const mail = `Content-Type: text/calendar\r\n\r\n${invitation}`;
		const { attachments } = await parseMessageBody(Buffer.from(mail), NO_LIMIT);

		assert.equal(attachments[0]?.content.toString(), invitation);
	});
});

describe("a mail with more than the host takes", () => {
	const html = (links: string) => `Content-Type: text/html\r\n\r\n${links}`;
	const plain = (length: number) =>
		`Content-Type: text/plain\r\n\r\n${"a".repeat(length)}`;
	const photo = (cid: string, length = 300) =>
		[
			"Content-Type: image/png",
			`Content-ID: <${cid}>`,
			"Content-Transfer-Encoding: base64",
			"",
			Buffer.alloc(length, cid).toString("base64"),
		].join("\r\n");
	const LINKS = '<img src="cid:one"><img src="cid:two">';
	const shown = (cid: string) =>
		`<img src="data:image/png;base64,${Buffer.alloc(300, cid).toString("base64")}">`;
	const linked = (cid: string) => `<img src="cid:${cid}">`;

	it("is refused for its text and for nothing else", async () => {
		const tooLarge = (error: unknown) =>
			error instanceof BodyParseError && error.failureCode === "TooLarge";

		await assert.rejects(parseMail(mailOf(plain(1001)), 1000), tooLarge);
		await assert.rejects(
			parseMail(mailOf(plain(600), html("b".repeat(401))), 1000),
			tooLarge,
		);
		const { text } = await parseMail(
			mailOf(plain(1000), FILE.replace("in the file", "x".repeat(5000))),
			1000,
		);
		assert.equal(text?.length, 1000);
	});

	for (const [when, parts] of [
		["after", [html(LINKS), photo("one"), photo("two")]],
		["before", [photo("one"), photo("two"), html(LINKS)]],
	] as const) {
		it(`shows a picture that came ${when} the HTML and does not fit by its link`, async () => {
			const taken: number[] = [];
			const { html: written } = await parseMail(
				mailOf(...parts),
				LINKS.length + 500,
				{},
				async (_file, content) => {
					taken.push((await buffer(content)).length);
					return undefined;
				},
			);

			assert.ok(
				[
					`${shown("one")}${linked("two")}`,
					`${linked("one")}${shown("two")}`,
				].includes(String(written)),
			);
			assert.deepEqual(taken, [300, 300]);
		});
	}

	it("hands on the whole of a picture that is too large to write into the HTML", async () => {
		const taken: Buffer[] = [];
		const { html: written } = await parseMail(
			mailOf(html(LINKS), photo("one", 200_000)),
			100_000,
			{},
			async (_file, content) => {
				taken.push(await buffer(content));
				return undefined;
			},
		);

		assert.equal(written, LINKS);
		assert.ok(taken[0]?.equals(Buffer.alloc(200_000, "one")));
	});

	it("leaves a picture out for text that comes after it", async () => {
		const { html: written, text } = await parseMail(
			mailOf(html(linked("one")), photo("one"), plain(500)),
			600,
		);

		assert.match(String(written), /cid:one/);
		assert.ok(text?.includes("a".repeat(500)));
	});

	it("takes an invitation only if it fits beside the text", async () => {
		const invitation = `Content-Type: text/calendar\r\n\r\n${"C".repeat(300)}`;
		const contentWith = async (length: number) => {
			const { attachments } = await parseMessageBody(
				mailOf(plain(length), invitation),
				1000,
			);
			return attachments[0]?.content.length;
		};

		assert.equal(await contentWith(500), 300);
		assert.equal(await contentWith(900), 0);
	});
});

it("reads a mail that ends in the headers of a file", async () => {
	const mail =
		'Subject: half\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: ';

	assert.equal(
		(await parseMessageBody(Buffer.from(mail), NO_LIMIT)).subject,
		"half",
	);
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

		await assert.rejects(
			parseMail(open, NO_LIMIT),
			(error) => error === broken,
		);
	});

	it("ends with the error of the file that could not be stored", async () => {
		const taken: number[] = [];
		await assert.rejects(
			parseMail(
				mailOf(FILE, FILE),
				NO_LIMIT,
				{},
				async (_file, _content, at) => {
					taken.push(at);
					throw broken;
				},
			),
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
				NO_LIMIT,
				{},
				() => Promise.reject(broken),
			),
			(error) => error === broken,
		);
		assert.ok(halted.destroyed);
	});
});
