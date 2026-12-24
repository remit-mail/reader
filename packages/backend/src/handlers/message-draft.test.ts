/**
 * A real mail goes through the real sync into SQLite, and the draft made from
 * it is read back the way a client receives it, refusals included. What the
 * description says of the same mail's text stands beside it.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	BodySyncQueueService,
	BodySyncService,
	OutboxAttachmentService,
	OutboxQueueService,
	SyncWarningService,
} from "@remit/mailbox-service";
import { FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	messageAtUid,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
	syncFolder,
} from "@remit/mailbox-service/test-helpers/test-store";
import { buildMailMessage, renderRawMessage } from "@remit/smtp-service";
import { buildBodyPartKey, buildMessageBodyKey } from "@remit/storage-service";
import { simpleParser } from "mailparser";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
import { upsertAccountSignature } from "./account-signature.js";
import { MessageOperations } from "./message.js";

const SUB = "sub-message-draft";
const accountConfigId = deriveAccountConfigId(SUB);

const mail = (...lines: string[]): Buffer =>
	Buffer.from(
		[
			"From: Dana Whitfield <dana@example.com>",
			"To: Me <me@example.com>, sam@example.com",
			"Cc: kim@example.com",
			"Subject: Lunch",
			"Date: Wed, 24 Jun 2026 09:14:00 +0000",
			"Message-ID: <m2@example.com>",
			"In-Reply-To: <m1@example.com>",
			"References: <m0@example.com> <m1@example.com>",
			"MIME-Version: 1.0",
			...lines,
		].join("\r\n"),
	);

const ATTACHMENT = [
	"Content-Type: application/pdf",
	'Content-Disposition: attachment; filename="menu.pdf"',
	"Content-Transfer-Encoding: base64",
	"",
	"JVBERi0=",
];

const HTML_MAIL = mail(
	'Content-Type: multipart/mixed; boundary="b"',
	"",
	"--b",
	"Content-Type: text/html; charset=utf-8",
	"",
	'<p style="color:red">Thursday?</p><img src="https://t.example/p.gif"><script>x()</script>',
	"--b",
	...ATTACHMENT,
	"--b--",
	"",
);

const PDF = { type: "application/pdf", size: 8, disposition: "attachment" };
const HTML_MAIL_PARTS = {
	type: "multipart/mixed",
	childNodes: [
		{ part: "1", type: "text/html", size: 97 },
		{ part: "2", ...PDF },
	],
};

const TEXT_FILE_MAIL = mail(
	'Content-Type: multipart/mixed; boundary="b"',
	"",
	"--b",
	"Content-Type: text/plain",
	'Content-Disposition: attachment; filename="notes.txt"',
	"",
	"in notes.txt",
	"--b",
	"Content-Type: text/plain",
	"",
	"Thursday?",
	"--b--",
	"",
);
const TEXT_FILE_MAIL_PARTS = {
	type: "multipart/mixed",
	childNodes: [
		{ part: "1", type: "text/plain", size: 12, disposition: "attachment" },
		{ part: "2", type: "text/plain", size: 9 },
	],
};

/** Fixed, because the store keeps parts by a hash of it, and with this one part 2 is ahead of part 1. */
const ACCOUNT_ID = "account-of-the-writer";

let store: Store;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let client: RemitClient;
let sends: RecordingQueue;
let bodies: RecordingQueue;

beforeEach(async () => {
	store = await openStore();
	account = await seedAccount(store, {
		accountConfigId,
		accountId: ACCOUNT_ID,
	});
	inbox = await seedMailbox(store, account, "INBOX");
	imap = new FakeImapServer();
	imap.addFolder("INBOX");
	sends = recordingQueue();
	bodies = recordingQueue();
	const storage = store.storage();
	const outboxAttachment = new OutboxAttachmentService({
		outboxMessageService: store.outboxMessage,
		outboxAttachmentService: store.outboxAttachment,
		storage,
	});
	client = {
		...store,
		storage,
		outboxAttachment,
		outboxQueue: new OutboxQueueService({
			outboxMessageService: store.outboxMessage,
			outboxAttachmentService: outboxAttachment,
			outboxSchedulingPartService: store.outboxSchedulingPart,
			accountService: store.account,
			queue: sends,
		}),
		bodySync: new BodySyncService(
			store.message,
			storage,
			store.threadMessage,
			store.address,
			store.mailboxSpecialUse,
			store.envelope,
			new SyncWarningService(store.syncWarning),
			spamConfigFor(store),
			silentLog,
		),
		bodySyncQueue: new BodySyncQueueService({ queue: bodies }),
		createConnectionScope: async () => ({
			getConnection: async () => imap.connection(),
			disconnect: async () => {},
		}),
	} as unknown as RemitClient;
});

afterEach(() => store.close());

const arrive = async (
	raw = HTML_MAIL,
	bodyStructure: { type: string } = HTML_MAIL_PARTS,
): Promise<string> => {
	const uid = imap.deliver("INBOX", raw, { bodyStructure });
	await syncFolder(store, account, inbox, imap);
	return (await messageAtUid(store, inbox, uid)).messageId;
};

const contextOf = (sub: string, config = testApiConfig()) => ({
	client,
	config,
	identity: {
		kind: "user" as const,
		accountConfigId: deriveAccountConfigId(sub),
		sub,
		email: "caller@example.com",
	},
});

const answer = async (made: Promise<object>) => {
	const response = await made.then(
		(body) => formatResponse({ ...body }),
		handleError,
	);
	return { status: response.statusCode, body: JSON.parse(response.body) };
};

const draft = (
	messageId: string,
	requestBody: Record<string, unknown>,
	sub = SUB,
	config = testApiConfig(),
) =>
	answer(
		MessageOperations.MessageOperations_createMessageDraft(
			{ request: { params: { messageId }, requestBody } } as unknown as Context,
			contextOf(sub, config),
		),
	);

const describeMail = (messageId: string) =>
	answer(
		MessageOperations.MessageOperations_describeMessage(
			{ request: { params: { messageId } } } as unknown as Context,
			contextOf(SUB),
		),
	);

/** What the body worker leaves behind once its attempts are spent. */
const giveUpOn = (messageId: string) =>
	client.storage.storeBodyPart({
		accountConfigId,
		accountId: account.accountId,
		messageId,
		partPath: ".sync-failed",
		content: Buffer.from("{}"),
	});

const drafts = async () =>
	(await store.outboxMessage.listByAccounts([account.accountId], {})).items;

describe("a draft made from a mail", () => {
	it("answers everybody, in the thread, over the cleaned original", async () => {
		const messageId = await arrive();

		const { status, body } = await draft(messageId, {
			kind: "ReplyAll",
			textBody: "Yes, <12:30>.",
			toAddresses: ["KIM@example.com", "new@example.com"],
		});

		assert.equal(status, 200, JSON.stringify(body));
		assert.equal(body.status, "draft");
		assert.equal(body.accountId, account.accountId);
		assert.equal(body.fromAddress, "me@example.com");
		assert.deepEqual(body.toAddresses, [
			"dana@example.com",
			"KIM@example.com",
			"new@example.com",
		]);
		assert.deepEqual(body.ccAddresses, ["sam@example.com"]);
		assert.equal(body.subject, "Re: Lunch");
		assert.equal(body.inReplyTo, "m2@example.com");
		assert.deepEqual(body.references, [
			"m0@example.com",
			"m1@example.com",
			"m2@example.com",
		]);
		assert.match(
			body.textBody,
			/^Yes, <12:30>\.\n\nOn Jun 24, 2026, 9:14\sAM UTC, Dana Whitfield <dana@example\.com> wrote:\n> Thursday\?$/,
		);
		assert.match(
			body.htmlBody,
			/^<p>Yes, &lt;12:30&gt;\.<\/p><p>On .+ wrote:<\/p><blockquote type="cite"><p>Thursday\?<\/p>\s*<\/blockquote>$/,
		);
		assert.equal((await drafts()).length, 1);
		assert.deepEqual(sends.sent, []);
	});

	it("carries the signature of the account it goes out from, above the quote", async () => {
		const messageId = await arrive();
		const { accountId: _, ...settings } = account;
		const second = await store.account.create(settings);
		await upsertAccountSignature(
			store.accountSetting,
			accountConfigId,
			account.accountId,
			{ plainText: "First account" },
		);
		await upsertAccountSignature(
			store.accountSetting,
			accountConfigId,
			second.accountId,
			{ plainText: "Second account" },
		);

		const { body } = await draft(messageId, {
			kind: "Reply",
			textBody: "Yes.",
			accountId: second.accountId,
		});

		assert.match(
			body.textBody,
			/^Yes\.\n\n-- \nSecond account\n\nOn .+ wrote:\n/,
		);
		assert.match(
			body.htmlBody,
			/^<p>Yes\.<\/p><p><\/p><p>-- <\/p><p>Second account<\/p><p>On /,
		);
	});

	it("forwards to whom it is told, outside the thread and without files", async () => {
		const messageId = await arrive();

		const { body } = await draft(messageId, {
			kind: "Forward",
			toAddresses: ["new@example.com"],
		});

		assert.deepEqual(body.toAddresses, ["new@example.com"]);
		assert.deepEqual(body.ccAddresses, []);
		assert.equal(body.subject, "Fwd: Lunch");
		assert.equal(body.inReplyTo, undefined);
		assert.deepEqual(body.references, []);
		assert.deepEqual(body.attachments, []);
		assert.match(
			body.textBody,
			/^-+ Forwarded message -+\nFrom: Dana Whitfield <dana@example\.com>\nDate: .+\nSubject: Lunch\nTo: Me <me@example\.com>, sam@example\.com\nCc: kim@example\.com\n\nThursday\?$/,
		);
	});

	it("quotes the text of a mail and never its text file, which keeps its own content", async () => {
		const messageId = await arrive(TEXT_FILE_MAIL, TEXT_FILE_MAIL_PARTS);
		const [first] = (await store.envelope.listBodyParts(messageId)).filter(
			(part) => !part.isMultipart,
		);
		assert.equal(first.partPath, "1", "the file comes first in the mail");

		const reply = await draft(messageId, { kind: "Reply" });
		const forward = await draft(messageId, {
			kind: "Forward",
			toAddresses: ["new@example.com"],
		});

		assert.match(reply.body.textBody, /wrote:\n> Thursday\?$/);
		assert.match(forward.body.textBody, /\n\nThursday\?$/);
		for (const { body } of [reply, forward]) {
			assert.doesNotMatch(body.htmlBody, /in notes\.txt/);
		}
		const file = await client.storage.retrieveBodyPart(
			accountConfigId,
			account.accountId,
			messageId,
			"1",
		);
		assert.equal(file?.toString(), "in notes.txt");
	});

	it("answers a mail with only attachments without a quote, and refuses to forward it", async () => {
		const messageId = await arrive(mail(...ATTACHMENT, ""), PDF);

		const forward = await draft(messageId, {
			kind: "Forward",
			toAddresses: ["new@example.com"],
		});
		assert.equal(forward.status, 400);
		assert.deepEqual(await drafts(), []);

		const reply = await draft(messageId, { kind: "Reply", textBody: "Thanks" });
		assert.equal(reply.body.textBody, "Thanks");
		assert.deepEqual(reply.body.toAddresses, ["dana@example.com"]);
		assert.deepEqual(reply.body.ccAddresses, []);
		assert.deepEqual((await describeMail(messageId)).body.body, {
			state: "None",
		});
	});
});

describe("a mail whose text went missing beside its stored mail", () => {
	const loseText = (messageId: string) =>
		client.storage.deleteKeys([
			buildBodyPartKey(accountConfigId, account.accountId, messageId, "1"),
		]);

	it("is quoted and described again, with nothing asked for", async () => {
		const messageId = await arrive();
		const drafted = await draft(messageId, { kind: "Reply" });
		const described = await describeMail(messageId);
		assert.equal(described.body.body.state, "Ready");

		await loseText(messageId);
		const again = await draft(messageId, { kind: "Reply" });
		assert.equal(again.status, 200, JSON.stringify(again.body));
		assert.equal(again.body.htmlBody, drafted.body.htmlBody);

		await loseText(messageId);
		assert.deepEqual((await describeMail(messageId)).body, described.body);
		assert.deepEqual(bodies.sent, []);
	});
});

describe("a description of a mail with a long text", () => {
	it("leaves the text out and still says where it is", async () => {
		const text = "a".repeat(768 * 1024 + 1);
		const messageId = await arrive(
			mail("Content-Type: text/plain; charset=utf-8", "", text),
			{ type: "text/plain", size: text.length } as { type: string },
		);

		const { status, body } = await describeMail(messageId);

		assert.equal(status, 200);
		assert.equal(body.body, undefined);
		assert.equal(body.bodyParts.length, 1);
	});
});

describe("a draft that cannot be made", () => {
	it("asks for a stored mail that went missing, until the worker has given up on it", async () => {
		const messageId = await arrive();
		await draft(messageId, { kind: "Reply" });
		const { uid } = await store.message.get(messageId);
		const ids = [accountConfigId, account.accountId, messageId] as const;
		await client.storage.deleteKeys([
			buildMessageBodyKey(...ids),
			buildBodyPartKey(...ids, "1"),
		]);

		const pending = await draft(messageId, { kind: "Reply" });
		assert.equal(pending.status, 409);
		assert.equal(pending.body.code, "message_text_pending");
		assert.equal(bodies.sent.length, 1);
		const { type, force, messages } = bodies.sent[0].body;
		assert.deepEqual(
			{ type, force, messages },
			{
				type: "SYNC_MESSAGE_BODY",
				force: true,
				messages: [{ messageId, uid }],
			},
		);

		assert.deepEqual((await describeMail(messageId)).body.body, {
			state: "Pending",
			partPath: "1",
		});
		assert.equal(bodies.sent.length, 1);

		await giveUpOn(messageId);
		assert.equal((await draft(messageId, { kind: "Reply" })).status, 422);
		assert.equal((await describeMail(messageId)).status, 422);
		assert.equal(bodies.sent.length, 1);
		assert.equal((await drafts()).length, 1);
	});

	it("is refused for now while the folder of a mail never stored is read again", async () => {
		const messageId = await arrive();
		await store.mailbox.update(account.accountId, inbox.mailboxId, {
			cursorState: "rebuilding",
		});

		const { status, body } = await draft(messageId, { kind: "Reply" });

		assert.equal(status, 409);
		assert.equal(body.code, "message_text_pending");
		assert.equal((await describeMail(messageId)).body.body.state, "Pending");
		assert.deepEqual(bodies.sent, []);
	});

	it("is refused for good for a mail never stored that the worker has given up on", async () => {
		const messageId = await arrive();
		await giveUpOn(messageId);

		assert.equal((await draft(messageId, { kind: "Reply" })).status, 422);
		assert.equal((await describeMail(messageId)).status, 422);
	});

	it("is refused only for a text whose quote needs more memory than the server has", async () => {
		const config = testApiConfig({ textMemoryBytes: 2 * 1024 * 1024 });
		const answers = [];
		for (const characters of ["a ", "a\t", 'a"']) {
			const messageId = await arrive(
				mail(
					"Content-Type: text/plain; charset=utf-8",
					"",
					characters.repeat(50_000),
				),
				{ type: "text/plain" },
			);
			answers.push(await draft(messageId, { kind: "Reply" }, SUB, config));
		}

		assert.deepEqual(
			answers.map(({ status }) => status),
			[200, 422, 422],
		);
		for (const { body } of answers.slice(1)) {
			assert.match(body.message, /too large to quote/);
		}
	});

	it("is not refused for its pictures, which the quote leaves out", async () => {
		const config = testApiConfig({ textMemoryBytes: 1024 * 1024 });
		const picture = `data:image/png;base64,${"A".repeat(2_000_000)}`;
		const messageId = await arrive(
			mail(
				"Content-Type: text/html; charset=utf-8",
				"",
				`<p>Thursday?</p><img src="${picture}">`,
			),
			{ type: "text/html" },
		);

		const { status, body } = await draft(
			messageId,
			{ kind: "Reply" },
			SUB,
			config,
		);

		assert.equal(status, 200, JSON.stringify(body));
		assert.match(body.textBody, /wrote:\n> Thursday\?$/);
		assert.doesNotMatch(body.htmlBody, /base64/);
	});

	it("is refused for good for a mail the parser rejects", async () => {
		const parts = Array.from({ length: 1001 }, () => ["--b", "", "x"]).flat();
		const messageId = await arrive(
			mail(
				'Content-Type: multipart/mixed; boundary="b"',
				"",
				...parts,
				"--b--",
				"",
			),
		);

		assert.equal((await draft(messageId, { kind: "Reply" })).status, 422);
		assert.equal((await describeMail(messageId)).status, 422);
		assert.deepEqual(await drafts(), []);
	});

	it("is refused for a forward to nobody, somebody else's mail and somebody else's account", async () => {
		const messageId = await arrive();
		const other = await seedAccount(store, {
			accountConfigId: deriveAccountConfigId("sub-other"),
		});

		const statuses = [
			await draft(messageId, { kind: "Forward" }),
			await draft(messageId, { kind: "Reply" }, "sub-other"),
			await draft(messageId, { kind: "Reply", accountId: other.accountId }),
		].map(({ status }) => status);

		assert.deepEqual(statuses, [400, 404, 403]);
		assert.deepEqual(await drafts(), []);
	});
});

/** The mail a forward goes out as, read back the way its receiver reads it. */
const arrivesAs = async (outboxMessageId: string) => {
	const outbox = await store.outboxMessage.get(
		accountConfigId,
		outboxMessageId,
	);
	const files = await client.outboxAttachment.contentsFor(
		accountConfigId,
		outbox.accountId,
		outboxMessageId,
	);
	return simpleParser(await renderRawMessage(buildMailMessage(outbox, files)), {
		ignoreEmbedded: true,
	});
};

const PLAN = Buffer.from("%PDF-1.4 the plan");
const PICTURE = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
const FORWARDED = Buffer.from(
	"From: kim@example.com\r\nSubject: Earlier\r\n\r\nThe earlier mail\r\n",
);

interface Part {
	type: string;
	headers?: string[];
	content?: Buffer;
	parts?: Part[];
	structure?: { disposition?: string; id?: string; name?: string };
}

const linesOf = ({ type, headers = [], content, parts }: Part): string[] => {
	if (parts) {
		const boundary = `b-${type.replace("/", "-")}`;
		return [
			`Content-Type: ${type}; boundary="${boundary}"`,
			"",
			...parts.flatMap((part) => [`--${boundary}`, ...linesOf(part)]),
			`--${boundary}--`,
			"",
		];
	}
	const isText = /^(?:text|message)\//.test(type);
	return [
		`Content-Type: ${type}`,
		...headers,
		...(isText ? [] : ["Content-Transfer-Encoding: base64"]),
		"",
		content?.toString(isText ? "utf8" : "base64") ?? "",
	];
};

const structureOf = (
	{ type, content, parts, structure = {} }: Part,
	path = "",
): { type: string } => {
	if (parts) {
		const childNodes = parts.map((part, index) =>
			structureOf(part, `${path}${path && "."}${index + 1}`),
		);
		return { ...(path && { part: path }), type, childNodes } as {
			type: string;
		};
	}
	const { name, ...known } = structure;
	return {
		part: path || "1",
		type,
		size: content?.byteLength,
		...known,
		...(name && { dispositionParameters: { filename: name } }),
	} as { type: string };
};

const file = (
	type: string,
	disposition: string,
	name: string,
	content: Buffer,
): Part => ({
	type,
	headers: [`Content-Disposition: ${disposition}; filename="${name}"`],
	content,
	structure: { disposition, name },
});

const TEXT: Part = { type: "text/plain", content: Buffer.from("The text") };
const FILE = file("application/pdf", "attachment", "plan.pdf", PLAN);
const PASTED: Part = {
	type: "image/png",
	headers: [
		"Content-ID: <picture@example.com>",
		'Content-Disposition: inline; filename="picture.png"',
	],
	content: PICTURE,
	structure: {
		disposition: "inline",
		id: "<picture@example.com>",
		name: "picture.png",
	},
};
const html = (words: string): Part => ({
	type: "text/html",
	content: Buffer.from(`${words}<img src="cid:picture@example.com">`),
});
const mixed = (...parts: Part[]): Part => ({ type: "multipart/mixed", parts });
const related = (...parts: Part[]): Part => ({
	type: "multipart/related",
	parts,
});

const ORIGINALS: {
	what: string;
	original: Part;
	files: [string, Buffer][];
	text?: RegExp;
}[] = [
	{
		what: "a file",
		original: mixed(TEXT, FILE),
		files: [["plan.pdf", PLAN]],
		text: /The text/,
	},
	{
		what: "a picture pasted into its text",
		original: related(html("<p>The text</p>"), PASTED),
		files: [["picture.png", PICTURE]],
		text: /The text/,
	},
	{
		what: "a pasted picture and a file",
		original: mixed(related(html("<p>The text</p>"), PASTED), FILE),
		files: [
			["picture.png", PICTURE],
			["plan.pdf", PLAN],
		],
		text: /The text/,
	},
	{
		what: "only a pasted picture",
		original: related(html(""), PASTED),
		files: [["picture.png", PICTURE]],
	},
	{
		what: "a photo as a phone sends it, shown in the mail and in no text",
		original: mixed(TEXT, file("image/png", "inline", "photo.png", PICTURE)),
		files: [["photo.png", PICTURE]],
		text: /The text/,
	},
	{
		what: "a picture and nothing else",
		original: file("image/png", "inline", "photo.png", PICTURE),
		files: [["photo.png", PICTURE]],
	},
	{
		what: "a file and nothing else",
		original: mixed(FILE),
		files: [["plan.pdf", PLAN]],
	},
	{
		what: "a mail inside it",
		original: mixed(
			TEXT,
			file("message/rfc822", "attachment", "earlier.eml", FORWARDED),
		),
		files: [["earlier.eml", FORWARDED]],
		text: /The text/,
	},
];

describe("a forward of a mail with", () => {
	for (const { what, original, files, text } of ORIGINALS) {
		it(`${what} brings all of it to the receiver`, async () => {
			const messageId = await arrive(
				mail(...linesOf(original)),
				structureOf(original),
			);

			const made = await draft(messageId, {
				kind: "Forward",
				toAddresses: ["new@example.com"],
			});

			assert.equal(made.status, 200, made.body.message);
			const arrived = await arrivesAs(made.body.outboxMessageId);
			assert.match(arrived.text ?? "", /Forwarded message/);
			if (text) assert.match(arrived.text ?? "", text);
			assert.deepEqual(
				arrived.attachments.map(({ filename, content }) => [
					filename,
					content.toString("latin1").trim(),
				]),
				files.map(([name, content]) => [
					name,
					content.toString("latin1").trim(),
				]),
			);
		});
	}
});
