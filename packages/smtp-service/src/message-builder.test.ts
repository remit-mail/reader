import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OutboxMessageItem } from "@remit/data-ports";
import nodemailer from "nodemailer";
import {
	buildMailMessage,
	type MailAttachment,
	type MailMessage,
	renderRawMessage,
	SLICE_BYTES,
} from "./message-builder.js";
import { directSmtpSocket, sendMail } from "./smtp-client.js";
import { startFakeSmtp } from "./test-fake-smtp.js";

const baseOutbox = (
	overrides: Partial<OutboxMessageItem> = {},
): OutboxMessageItem => ({
	outboxMessageId: "outbox-1",
	accountId: "account-1",
	accountConfigId: "config-1",
	fromAddress: "sender@example.com",
	toAddresses: ["to@example.com"],
	ccAddresses: [],
	bccAddresses: [],
	messageIdValue: "generated-id@example.com",
	references: [],
	status: "queued",
	appendedUid: 0,
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
	...overrides,
});

describe("buildMailMessage", () => {
	it("stamps the Sent copy with the moment the send was recorded", () => {
		const message = buildMailMessage(baseOutbox({ sentAt: 1_700_000_000_000 }));
		assert.deepEqual(message.date, new Date(1_700_000_000_000));
	});

	it("leaves the date to the transport while the message is still going out", () => {
		const message = buildMailMessage(baseOutbox({ sentAt: undefined }));
		assert.equal(message.date, undefined);
	});

	it("formats From as a quoted display name when fromName is set", () => {
		const message = buildMailMessage(
			baseOutbox({
				fromName: "Alice Sender",
				fromAddress: "alice@example.com",
			}),
		);
		assert.equal(message.from, '"Alice Sender" <alice@example.com>');
	});

	it("escapes a display name that carries a quote", () => {
		const message = buildMailMessage(
			baseOutbox({
				fromName: 'Al "Big" Sender',
				fromAddress: "alice@example.com",
			}),
		);
		assert.equal(message.from, '"Al \\"Big\\" Sender" <alice@example.com>');
	});

	it("uses the bare address as From when fromName is absent", () => {
		const message = buildMailMessage(
			baseOutbox({ fromName: undefined, fromAddress: "alice@example.com" }),
		);
		assert.equal(message.from, "alice@example.com");
	});

	it("wraps messageIdValue in angle brackets", () => {
		const message = buildMailMessage(
			baseOutbox({ messageIdValue: "abc.123@example.com" }),
		);
		assert.equal(message.messageId, "<abc.123@example.com>");
	});

	it("carries recipient and body fields through unchanged", () => {
		const message = buildMailMessage(
			baseOutbox({
				toAddresses: ["a@example.com", "b@example.com"],
				ccAddresses: ["c@example.com"],
				bccAddresses: ["d@example.com"],
				replyToAddress: "reply@example.com",
				subject: "Hello",
				textBody: "plain text",
				htmlBody: "<p>html</p>",
			}),
		);
		assert.deepEqual(message.to, ["a@example.com", "b@example.com"]);
		assert.deepEqual(message.cc, ["c@example.com"]);
		assert.deepEqual(message.bcc, ["d@example.com"]);
		assert.equal(message.replyTo, "reply@example.com");
		assert.equal(message.subject, "Hello");
		assert.equal(message.text, "plain text");
		assert.equal(message.html, "<p>html</p>");
	});

	it("wraps inReplyTo in angle brackets when present", () => {
		const message = buildMailMessage(
			baseOutbox({ inReplyTo: "parent@example.com" }),
		);
		assert.equal(message.inReplyTo, "<parent@example.com>");
	});

	it("puts exactly one pair of brackets on an id stored with its own", () => {
		const message = buildMailMessage(
			baseOutbox({
				inReplyTo: "<parent@example.com>",
				references: ["<<root@example.com>>", "<parent@example.com>"],
			}),
		);
		assert.equal(message.inReplyTo, "<parent@example.com>");
		assert.equal(message.references, "<root@example.com> <parent@example.com>");
	});

	it("leaves inReplyTo undefined when absent", () => {
		const message = buildMailMessage(baseOutbox({ inReplyTo: undefined }));
		assert.equal(message.inReplyTo, undefined);
	});

	it("angle-brackets each reference and joins them with spaces", () => {
		const message = buildMailMessage(
			baseOutbox({ references: ["one@example.com", "two@example.com"] }),
		);
		assert.equal(message.references, "<one@example.com> <two@example.com>");
	});

	it("produces an empty references string when there are none", () => {
		const message = buildMailMessage(baseOutbox({ references: [] }));
		assert.equal(message.references, "");
	});

	it("passes attachments through to the built message", () => {
		const attachments: MailAttachment[] = [
			{
				filename: "invoice.pdf",
				content: Buffer.from("pdf-bytes"),
				contentType: "application/pdf",
			},
			{
				filename: "logo.png",
				content: Buffer.from("png-bytes"),
				contentType: "image/png",
				cid: "logo-cid",
				contentDisposition: "inline",
			},
		];
		const message = buildMailMessage(baseOutbox(), attachments);
		assert.deepEqual(message.attachments, attachments);
	});

	it("leaves attachments undefined when none are provided", () => {
		const message = buildMailMessage(baseOutbox());
		assert.equal(message.attachments, undefined);
	});
});

/**
 * `send-mime.spec.ts` compares both copies off a real server, which covers every
 * shape the API can currently produce. What it cannot reach is what the compose
 * path never sets — a display name, an attachment — so those are asserted here.
 */
describe("renderRawMessage", () => {
	const headerOf = (raw: string, name: string): string | undefined => {
		const head = raw.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, " ");
		return head
			.split(/\r?\n/)
			.find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
			?.slice(name.length + 1)
			.trim();
	};

	it("carries the display name into the rendered From", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({
						fromName: "Alice Sender",
						fromAddress: "alice@example.com",
					}),
				),
			),
		);
		assert.equal(headerOf(raw, "From"), "Alice Sender <alice@example.com>");
	});

	it("keeps a display name with a comma from splitting into two addresses", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({ fromName: "Doe, John", fromAddress: "j@example.com" }),
				),
			),
		);
		assert.equal(headerOf(raw, "From"), '"Doe, John" <j@example.com>');
	});

	it("keeps the quotes inside a display name", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({
						fromName: 'Al "Big" Sender',
						fromAddress: "a@example.com",
					}),
				),
			),
		);
		assert.equal(
			headerOf(raw, "From"),
			'"Al \\"Big\\" Sender" <a@example.com>',
		);
	});

	it("renders text and HTML bodies as a multipart/alternative", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({ textBody: "plain text", htmlBody: "<p>html</p>" }),
				),
			),
		);
		assert.match(
			headerOf(raw, "Content-Type") ?? "",
			/^multipart\/alternative/,
		);
		assert.match(raw, /Content-Type: text\/plain/);
		assert.match(raw, /Content-Type: text\/html/);
	});

	it("renders a text-only body without an HTML alternative", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({ textBody: "plain text", htmlBody: undefined }),
				),
			),
		);
		assert.match(headerOf(raw, "Content-Type") ?? "", /^text\/plain/);
		assert.ok(!raw.includes("text/html"));
	});

	it("renders each attachment as its own part", async () => {
		const attachments: MailAttachment[] = [
			{
				filename: "invoice.pdf",
				content: Buffer.from("pdf-bytes"),
				contentType: "application/pdf",
			},
			{
				filename: "logo.png",
				content: Buffer.from("png-bytes"),
				contentType: "image/png",
				cid: "logo-cid",
				contentDisposition: "inline",
			},
		];
		const raw = String(
			await renderRawMessage(
				buildMailMessage(baseOutbox({ textBody: "body" }), attachments),
			),
		);

		assert.match(headerOf(raw, "Content-Type") ?? "", /^multipart\/mixed/);
		assert.match(raw, /Content-Type: application\/pdf; name=invoice\.pdf/);
		assert.match(raw, /Content-Disposition: attachment; filename=invoice\.pdf/);
		assert.match(raw, /Content-Type: image\/png; name=logo\.png/);
		assert.match(raw, /Content-Disposition: inline; filename=logo\.png/);
		assert.match(raw, /Content-ID: <logo-cid>/);
		assert.ok(raw.includes(Buffer.from("pdf-bytes").toString("base64")));
		assert.ok(raw.includes(Buffer.from("png-bytes").toString("base64")));
	});

	it("puts a file the html body refers to inline, next to the html", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({
						textBody: "see below",
						htmlBody: '<p>see below</p><p><img src="cid:shot-1@remit"></p>',
					}),
					[
						{
							filename: "shot.png",
							content: Buffer.from("png-bytes"),
							contentType: "image/png",
							cid: "shot-1@remit",
						},
					],
				),
			),
		);

		assert.match(raw, /Content-Type: multipart\/related; type="text\/html"/);
		assert.match(raw, /Content-Disposition: inline; filename=shot\.png/);
		assert.match(raw, /Content-ID: <shot-1@remit>/);
	});

	it("sends a file the html body does not refer to as an ordinary attachment", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({ textBody: "attached", htmlBody: "<p>attached</p>" }),
					[
						{
							filename: "photo.png",
							content: Buffer.from("png-bytes"),
							contentType: "image/png",
							cid: "photo-1@remit",
						},
					],
				),
			),
		);

		assert.match(raw, /Content-Disposition: attachment; filename=photo\.png/);
		assert.ok(!raw.includes("Content-ID"));
		assert.ok(!raw.includes("multipart/related"));
	});

	it("dates the rendered copy from the moment the send was recorded", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(baseOutbox({ sentAt: 1_700_000_000_000 })),
			),
		);
		assert.equal(
			new Date(headerOf(raw, "Date") ?? "").getTime(),
			1_700_000_000_000,
		);
	});

	it("carries addressing and identity headers through unchanged", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({
						toAddresses: ["a@example.com", "b@example.com"],
						ccAddresses: ["c@example.com"],
						replyToAddress: "reply@example.com",
						subject: "Quarterly numbers",
						messageIdValue: "abc.123@example.com",
						inReplyTo: "parent@example.com",
						references: ["one@example.com", "two@example.com"],
					}),
				),
			),
		);

		assert.equal(headerOf(raw, "To"), "a@example.com, b@example.com");
		assert.equal(headerOf(raw, "Cc"), "c@example.com");
		assert.equal(headerOf(raw, "Reply-To"), "reply@example.com");
		assert.equal(headerOf(raw, "Subject"), "Quarterly numbers");
		assert.equal(headerOf(raw, "Message-ID"), "<abc.123@example.com>");
		assert.equal(headerOf(raw, "In-Reply-To"), "<parent@example.com>");
		assert.equal(
			headerOf(raw, "References"),
			"<one@example.com> <two@example.com>",
		);
	});

	// Only the sender ever reads this render, so the header stays. An SMTP
	// transport strips it from the copy that goes to a recipient.
	it("keeps Bcc on the copy filed in Sent", async () => {
		const raw = String(
			await renderRawMessage(
				buildMailMessage(baseOutbox({ bccAddresses: ["hidden@example.com"] })),
			),
		);
		assert.equal(headerOf(raw, "Bcc"), "hidden@example.com");
	});
});

describe("a calendar scheduling message", () => {
	const ICAL = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:meeting@test",
		"DTSTAMP:20260901T000000Z",
		"DTSTART:20260907T090000Z",
		"END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");

	it("carries its iCalendar as a text/calendar part with the iTIP method", async () => {
		const raw = (
			await renderRawMessage(
				buildMailMessage(
					baseOutbox({
						subject: "Invitation: Planning",
						textBody: "Invitation",
					}),
					[],
					{ method: "Request", icalData: ICAL },
				),
			)
		).toString("utf8");

		assert.match(raw, /Content-Type: multipart\/alternative/);
		assert.match(
			raw,
			/Content-Type: text\/calendar; charset=utf-8; method=REQUEST/,
		);
		assert.match(raw, /Content-Type: text\/plain/);
	});

	it("is a plain message when the outbox row carries no part", async () => {
		const raw = (
			await renderRawMessage(
				buildMailMessage(baseOutbox({ textBody: "Hi" }), [], null),
			)
		).toString("utf8");

		assert.doesNotMatch(raw, /text\/calendar/);
	});
});

describe("a file goes into the message in slices", () => {
	const bytes = (length: number): Buffer =>
		Buffer.from(Array.from({ length }, (_, i) => (i * 31 + (i >> 8)) % 256));
	const dottedLines = (length: number): Buffer =>
		Buffer.alloc(
			length,
			"Subject: inner\r\n\r\n.a line that starts with a dot\r\n",
		);

	const messageWith = (attachments: MailAttachment[]): MailMessage =>
		buildMailMessage(
			baseOutbox({
				subject: "Files",
				textBody: "See the files.",
				htmlBody: '<p>See <img src="cid:shown@remit"></p>',
				sentAt: 1_700_000_000_000,
			}),
			attachments,
			{ method: "Request", icalData: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" },
		);

	// The message as nodemailer builds it when it holds every file whole.
	const builtWhole = async (
		message: MailMessage,
		newline?: string,
	): Promise<string> => {
		const transport = nodemailer.createTransport({
			streamTransport: true,
			buffer: true,
			...(newline && { newline }),
		});
		return String((await transport.sendMail(message)).message);
	};

	// Nodemailer draws a new boundary for every message it builds.
	const comparable = (raw: string): string =>
		raw.replace(/--_NmP-[0-9a-f]{16}-/g, "--_NmP-");

	const sentOverSmtp = async (message: MailMessage): Promise<string> => {
		const server = await startFakeSmtp();
		const result = await sendMail(
			{
				host: "127.0.0.1",
				port: server.port,
				secure: false,
				startTls: false,
				user: "user@example.com",
				credentials: { kind: "password", password: "secret" },
				getSocket: directSmtpSocket,
			},
			message,
		).finally(() => server.close());
		assert.equal(result.success, true);
		return server.received
			.join("")
			.replace(/\r\n\.\r\n$/, "\r\n")
			.replace(/^\.\./gm, ".");
	};

	const cases: Record<string, MailAttachment[]> = {
		"a mail as a file, in plain text": [
			{
				filename: "inner.eml",
				content: dottedLines(2 * SLICE_BYTES + 5),
				contentType: "message/rfc822",
			},
		],
		"a mail as a file, with accents": [
			{
				filename: "inner.eml",
				content: Buffer.from("r\xe9sum\xe9\r\n".repeat(9000), "latin1"),
				contentType: "message/rfc822",
			},
		],
		"a picture in the text, a text file and an empty file": [
			{
				filename: "shown.png",
				content: bytes(3 * SLICE_BYTES - 1),
				contentType: "image/png",
				cid: "shown@remit",
			},
			{
				filename: "notes.txt",
				content: dottedLines(SLICE_BYTES + 2),
				contentType: "text/plain",
			},
			{
				filename: "empty.bin",
				content: Buffer.alloc(0),
				contentType: "application/octet-stream",
			},
		],
	};
	for (const length of [
		1,
		57,
		58,
		SLICE_BYTES - 1,
		SLICE_BYTES,
		SLICE_BYTES + 1,
		2 * SLICE_BYTES - 1,
		2 * SLICE_BYTES,
		2 * SLICE_BYTES + 1,
	]) {
		cases[`a file of ${length} bytes`] = [
			{
				filename: "file.pdf",
				content: bytes(length),
				contentType: "application/pdf",
			},
		];
	}

	for (const [name, attachments] of Object.entries(cases)) {
		it(`leaves the mail and its copy for Sent as they were: ${name}`, async () => {
			const message = messageWith(attachments);

			const copy = String(await renderRawMessage(message));
			const sent = await sentOverSmtp(message);

			assert.ok(comparable(copy) === comparable(await builtWhole(message)));
			assert.ok(
				comparable(sent) === comparable(await builtWhole(message, "\r\n")),
			);
		});
	}
});
