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
	OUTBOX_ATTACHMENT_MAX_COUNT,
	OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES,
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
import type { StorageService } from "@remit/storage-service";
import { buildBodyPartKey, buildMessageBodyKey } from "@remit/storage-service";
import { simpleParser } from "mailparser";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
import { upsertAccountSignature } from "./account-signature.js";
import { MessageOperations } from "./message.js";
import { copyOutboxAttachment } from "./outbox-attachment.js";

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

const PDF = {
	type: "application/pdf",
	size: 8,
	disposition: "attachment",
	dispositionParameters: { filename: "menu.pdf" },
};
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

/** What of the client depends on how much text of one mail the server takes. */
const takingTextOf = (
	maxMailTextBytes: number,
	storage: StorageService = client.storage,
) => ({
	maxMailTextBytes,
	bodySync: new BodySyncService(
		store.message,
		storage,
		store.threadMessage,
		store.address,
		store.mailboxSpecialUse,
		store.envelope,
		new SyncWarningService(store.syncWarning),
		spamConfigFor(store),
		maxMailTextBytes,
		silentLog,
	),
});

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
		...takingTextOf(Number.POSITIVE_INFINITY, storage),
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

const describeMail = (messageId: string, sub = SUB) =>
	answer(
		MessageOperations.MessageOperations_describeMessage(
			{ request: { params: { messageId } } } as unknown as Context,
			contextOf(sub),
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

const isGivenUp = (messageId: string) =>
	client.storage.bodyPartExists(
		accountConfigId,
		account.accountId,
		messageId,
		".sync-failed",
	);

const drafts = async () =>
	(await store.outboxMessage.listByAccounts([account.accountId], {})).items;

describe("a draft made from a mail", () => {
	it("answers everybody, in the thread, over the cleaned original", async () => {
		const messageId = await arrive();

		const { status, body } = await draft(messageId, {
			kind: "ReplyAll",
			textBody: "Yes, <12:30>.",
			toAddresses: ["KIM@example.com", "new@example.com"],
			ccAddresses: ["SAM@example.com", "lee@example.com"],
			bccAddresses: ["dana@example.com", "robin@example.com"],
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
		assert.deepEqual(body.ccAddresses, ["sam@example.com", "lee@example.com"]);
		assert.deepEqual(body.bccAddresses, ["robin@example.com"]);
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
			account,
			{ plainText: "First account" },
		);
		await upsertAccountSignature(
			store.accountSetting,
			accountConfigId,
			second,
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

	it("forwards to whom it is told, outside the thread and with its files", async () => {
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
		assert.deepEqual(
			body.attachments.map(({ filename, state }: Record<string, string>) => [
				filename,
				state,
			]),
			[["menu.pdf", "Stored"]],
		);
		assert.deepEqual(body.attachmentsLeftBehind, []);
		assert.equal(body.missingOriginalId, undefined);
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

	it("answers a mail with only attachments without a quote, and forwards its head and its file", async () => {
		const messageId = await arrive(mail(...ATTACHMENT, ""), PDF);

		const forward = await draft(messageId, {
			kind: "Forward",
			toAddresses: ["new@example.com"],
		});
		assert.match(forward.body.textBody, /Cc: kim@example\.com\s*$/);
		assert.equal(forward.body.attachments.length, 1);

		const reply = await draft(messageId, { kind: "Reply", textBody: "Thanks" });
		assert.equal(reply.body.textBody, "Thanks");
		assert.equal(reply.body.attachmentsLeftBehind, undefined);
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

describe("what a description asks of the app database and the storage", () => {
	/**
	 * What `describing` asks for. Nothing is answered until `together` questions have
	 * been asked, so questions that wait for one another never end.
	 */
	const asked = async (together: number, describing: () => Promise<void>) => {
		const questions: string[] = [];
		const { promise: answered, resolve: answerAll } =
			Promise.withResolvers<void>();
		const far = <T extends object>(target: T): T =>
			new Proxy(target, {
				get: (_, property) => {
					const value = Reflect.get(target, property);
					if (typeof value !== "function") return value;
					return async (...args: unknown[]) => {
						questions.push(String(property));
						if (questions.length === together) answerAll();
						await answered;
						return value.apply(target, args);
					};
				},
			});
		const near = client;
		client = {
			...near,
			account: far(near.account),
			accountSetting: far(near.accountSetting),
			label: far(near.label),
			storage: far(near.storage),
		};
		await describing();
		client = near;
		return questions.sort();
	};

	const APP_DATABASE = ["get", "listAllByAccountConfig", "listByAccountConfig"];

	it("is asked together, and of the storage only for the owner", {
		timeout: 10_000,
	}, async () => {
		const messageId = await arrive();
		const { labelId } = await store.label.create({
			accountConfigId,
			name: "Work",
		});
		await store.messageLabel.apply({ messageId, labelId, accountConfigId });
		// The first one stores the parts, and the check for spam with them.
		await describeMail(messageId);
		const described = await describeMail(messageId);
		assert.equal(described.body.body.state, "Ready");
		assert.equal(described.body.message.labels[0].name, "Work");

		assert.deepEqual(
			await asked(5, async () => {
				assert.deepEqual(await describeMail(messageId), described);
			}),
			["bodyPartExists", ...APP_DATABASE, "retrieveBodyPartWithin"],
		);
		assert.deepEqual(
			await asked(3, async () => {
				const { status, body } = await describeMail(messageId, "a-stranger");
				assert.equal(status, 404);
				assert.equal(body.message, "Message not found");
			}),
			APP_DATABASE,
		);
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
		assert.equal((await describeMail(messageId)).body.body, undefined);
	});
});

describe("a mail with more text than the server takes", () => {
	const TEXT = "a ".repeat(5000);
	const arriveAs = (size: number) => {
		const structure = { type: "text/plain", encoding: "7bit", size };
		return arrive(mail("Content-Type: text/plain", "", TEXT), structure);
	};
	const rawOf = (messageId: string) =>
		answer(
			MessageOperations.MessageOperations_getRawMessage(
				{ request: { params: { messageId } } } as unknown as Context,
				contextOf(SUB),
			),
		);

	it("is not fetched to open it, and opens once the server takes more", async () => {
		const messageId = await arriveAs(TEXT.length);
		Object.assign(client, takingTextOf(TEXT.length - 1));

		const { status, body } = await describeMail(messageId);

		assert.equal(status, 422);
		assert.match(body.message, /too large for this server/);
		assert.deepEqual(imap.commands("BODY"), []);

		Object.assign(client, takingTextOf(TEXT.length + 10));
		assert.equal((await describeMail(messageId)).status, 200);
	});

	it("is refused in the same words when the mail server names another size", async () => {
		const messageId = await arriveAs(10);
		Object.assign(client, takingTextOf(TEXT.length - 1));

		for (const read of [describeMail, rawOf]) {
			const { status, body } = await read(messageId);
			assert.equal(status, 422);
			assert.match(body.message, /too large for this server/);
		}
	});

	it("opens with a large file beside its text", async () => {
		const [file, text] = TEXT_FILE_MAIL_PARTS.childNodes;
		const structure = {
			...TEXT_FILE_MAIL_PARTS,
			childNodes: [{ ...file, size: 5000 }, text],
		};
		const messageId = await arrive(TEXT_FILE_MAIL, structure);
		Object.assign(client, takingTextOf(1000));

		assert.equal((await describeMail(messageId)).status, 200);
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

	it("is tried again for a mail never stored that the worker has given up on", async () => {
		const messageId = await arrive();
		const { uid } = await store.message.get(messageId);
		await giveUpOn(messageId);
		await store.syncWarning.recordFailures([
			{
				accountConfigId,
				accountId: account.accountId,
				mailboxId: inbox.mailboxId,
				uidValidity: inbox.uidValidity,
				uid,
				stage: "Body",
			},
		]);
		const failures = () => store.syncWarning.listByMailboxId(inbox.mailboxId);

		imap.failNext.BODY = new Error("made up");
		assert.equal((await draft(messageId, { kind: "Reply" })).status, 422);
		assert.equal((await failures()).length, 1);

		assert.equal((await describeMail(messageId)).status, 200);
		assert.deepEqual(await failures(), []);
		assert.equal(await isGivenUp(messageId), false);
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

describe("a forward that cannot take everything along", () => {
	const forwardOf = async (original: Part) => {
		const messageId = await arrive(
			mail(...linesOf(original)),
			structureOf(original),
		);
		return draft(messageId, {
			kind: "Forward",
			toAddresses: ["new@example.com"],
		});
	};

	it("takes as many files as a mail can have, and says which one stayed", async () => {
		const files = Array.from({ length: 26 }, (_, index) =>
			file("application/pdf", "attachment", `${index + 1}.pdf`, PLAN),
		);

		const { body } = await forwardOf(mixed(TEXT, ...files));

		assert.equal(body.attachments.length, 25);
		assert.equal(body.attachmentsLeftBehind.length, 1);
		assert.match(body.attachmentsLeftBehind[0], /25 files.+"26\.pdf"/);
	});

	it("says so for a picture that has no part, and not for one that has", async () => {
		const written: Part = {
			type: "text/html",
			content: Buffer.from('<img src="data:image/png;base64,iVBORw0KGgo=">'),
		};

		const alone = await forwardOf(mixed(written));
		const pasted = await forwardOf(related(html("<p>The text</p>"), PASTED));

		assert.match(
			alone.body.attachmentsLeftBehind.join(),
			/a picture in the text/,
		);
		assert.deepEqual(pasted.body.attachmentsLeftBehind, []);
	});

	it("is refused for a mail with nothing to forward", async () => {
		const { status } = await forwardOf({
			type: "text/calendar",
			content: Buffer.from("BEGIN:VCALENDAR"),
		});

		assert.equal(status, 400);
		assert.deepEqual(await drafts(), []);
	});

	for (const { what, fail } of [
		{
			what: "storage fails",
			fail: async () => {
				throw new Error("storage is gone");
			},
		},
		{
			what: "a copy disappears before it is confirmed",
			fail: ({ outboxAttachmentId }: { outboxAttachmentId: string }) =>
				store.outboxAttachment.deleteMany(accountConfigId, [
					outboxAttachmentId,
				]),
		},
	]) {
		it(`leaves a draft that nobody can send when ${what} halfway`, async () => {
			const { storeOutboxAttachment } = client.storage;
			let stored = 0;
			client.storage.storeOutboxAttachment = async (params) => {
				stored += 1;
				if (stored === 2) await fail(params);
				return storeOutboxAttachment(params);
			};

			const { status } = await forwardOf(mixed(TEXT, FILE, FILE));

			assert.equal(status, 500);
			const [{ outboxMessageId, textBody }] = await drafts();
			assert.doesNotMatch(textBody ?? "", /Forwarded message/);
			await assert.rejects(
				() => client.outboxQueue.send(accountConfigId, outboxMessageId),
				{ name: "ForwardOriginalMissingError" },
			);
		});
	}
});

describe("copying one file of a mail to a draft", () => {
	const newDraft = (configId = accountConfigId) =>
		store.outboxMessage.create({
			accountId: account.accountId,
			accountConfigId: configId,
			fromAddress: "me@example.com",
			toAddresses: ["new@example.com"],
			messageIdValue: `<${Math.random()}@example.com>`,
			status: "draft",
		});

	const copy = (
		outboxMessageId: string,
		messageId: string,
		partPath = "2",
		sub = SUB,
		query = {},
	) =>
		answer(
			copyOutboxAttachment(
				{
					request: {
						params: { outboxMessageId },
						query,
						requestBody: { messageId, partPath },
					},
				} as unknown as Context,
				contextOf(sub),
			),
		);

	const filesOn = (outboxMessageId: string) =>
		client.outboxAttachment.listFor(accountConfigId, outboxMessageId);

	it("gives the same file for a second call, and for two calls at once", async () => {
		const messageId = await arrive();
		const [once, together] = [await newDraft(), await newDraft()].map(
			({ outboxMessageId }) => outboxMessageId,
		);

		const first = await copy(once, messageId);
		const second = await copy(once, messageId);
		const both = await Promise.all([
			copy(together, messageId),
			copy(together, messageId),
		]);

		assert.equal(first.status, 200, JSON.stringify(first.body));
		assert.equal(first.body.filename, "menu.pdf");
		assert.equal(first.body.state, "Stored");
		assert.deepEqual(second, first);
		assert.equal(both[0].status, 200, JSON.stringify(both[0].body));
		assert.deepEqual(both[1], both[0]);
		assert.equal((await filesOn(once)).length, 1);
		assert.equal((await filesOn(together)).length, 1);
		assert.notEqual(
			first.body.outboxAttachmentId,
			both[0].body.outboxAttachmentId,
		);
	});

	it("refuses a file that the draft has no room for, and leaves the draft as it was", async () => {
		const messageId = await arrive();
		for (const [reason, count, sizeBytes] of [
			["MessageTooLarge", 1, OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES],
			["TooManyAttachments", OUTBOX_ATTACHMENT_MAX_COUNT, 1],
		] as const) {
			const { outboxMessageId } = await newDraft();
			for (let held = 0; held < count; held += 1) {
				await client.outboxAttachment.mint({
					accountConfigId,
					outboxMessageId,
					filename: "held.bin",
					contentType: "application/octet-stream",
					sizeBytes,
				});
			}

			const { status, body } = await copy(outboxMessageId, messageId);

			assert.equal(status, 413);
			assert.equal(body.reason, reason);
			assert.match(body.message, /menu\.pdf/);
			assert.equal((await filesOn(outboxMessageId)).length, count);
		}
	});

	it("puts a file on a mail that may have arrived, unless the caller says not to", async () => {
		const messageId = await arrive();
		const { outboxMessageId } = await newDraft();
		await store.outboxMessage.update(accountConfigId, outboxMessageId, {
			status: "unfiled",
		});

		const refused = await copy(outboxMessageId, messageId, "2", SUB, {
			mayHaveArrived: false,
		});

		assert.equal(refused.status, 409);
		assert.match(refused.body.message, /may already have arrived/);
		assert.deepEqual(await filesOn(outboxMessageId), []);
		assert.equal((await copy(outboxMessageId, messageId)).status, 200);
	});

	it("refuses somebody else's mail or draft, and a part that is no file", async () => {
		const messageId = await arrive();
		const other = deriveAccountConfigId("sub-other");
		const mine = await newDraft();
		const theirs = await newDraft(other);

		const statuses = [
			await copy(theirs.outboxMessageId, messageId, "2", "sub-other"),
			await copy(theirs.outboxMessageId, messageId),
			await copy(mine.outboxMessageId, messageId, "1"),
			await copy(mine.outboxMessageId, messageId, ".materialized"),
		].map(({ status }) => status);

		assert.deepEqual(statuses, [404, 403, 404, 404]);
		assert.deepEqual(await filesOn(mine.outboxMessageId), []);
		assert.deepEqual(
			await client.outboxAttachment.listFor(other, theirs.outboxMessageId),
			[],
		);
	});

	it("answers 409 and asks for the mail while it is not stored, and copies it after", async () => {
		const messageId = await arrive();
		const { outboxMessageId } = await newDraft();
		await copy((await newDraft()).outboxMessageId, messageId);
		const ids = [accountConfigId, account.accountId, messageId] as const;
		const raw = await client.storage.retrieveMessageBody(...ids);
		assert.ok(raw);
		await client.storage.deleteKeys([
			buildMessageBodyKey(...ids),
			buildBodyPartKey(...ids, "2"),
		]);

		const pending = await copy(outboxMessageId, messageId);
		assert.equal(pending.status, 409);
		assert.equal(pending.body.code, "message_text_pending");
		assert.equal(bodies.sent.length, 1);
		assert.deepEqual(await filesOn(outboxMessageId), []);

		await client.storage.storeMessageBody({
			accountConfigId,
			accountId: account.accountId,
			messageId,
			content: raw,
		});
		assert.equal((await copy(outboxMessageId, messageId)).status, 200);
	});

	it("gives a picture without a usable name one", async () => {
		const nameless: Part = { type: "image/svg+xml", content: PICTURE };
		const original = mixed(
			TEXT,
			nameless,
			file("image/png", "inline", "..", PICTURE),
		);
		const messageId = await arrive(
			mail(...linesOf(original)),
			structureOf(original),
		);
		const { outboxMessageId } = await newDraft();

		const copies = [
			await copy(outboxMessageId, messageId, "2"),
			await copy(outboxMessageId, messageId, "3"),
		];

		assert.deepEqual(
			copies.map(({ body }) => body.filename),
			["picture.svg", "picture.png"],
		);
	});
});
