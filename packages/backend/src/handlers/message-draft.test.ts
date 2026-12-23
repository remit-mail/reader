/**
 * A real mail goes through the real sync into SQLite, and the draft made from
 * it is read back the way a client receives it, refusals included.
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
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import { handleError } from "../error.js";
import { formatResponse } from "../response.js";
import type { RemitClient } from "../service/data-client.js";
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

let store: Store;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let client: RemitClient;
let sends: RecordingQueue;
let cued: unknown[];

beforeEach(async () => {
	store = await openStore();
	account = await seedAccount(store, { accountConfigId });
	inbox = await seedMailbox(store, account, "INBOX");
	imap = new FakeImapServer();
	imap.addFolder("INBOX");
	sends = recordingQueue();
	cued = [];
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
		bodySyncQueue: {
			requestBodySync: async (input: unknown) => {
				cued.push(input);
			},
		},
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

const draft = async (
	messageId: string,
	requestBody: Record<string, unknown>,
	sub = SUB,
) => {
	const response = await MessageOperations.MessageOperations_createMessageDraft(
		{ request: { params: { messageId }, requestBody } } as unknown as Context,
		{
			client,
			config: testApiConfig(),
			identity: {
				kind: "user",
				accountConfigId: deriveAccountConfigId(sub),
				sub,
				email: "caller@example.com",
			},
		},
	).then((made) => formatResponse({ ...made }), handleError);
	return { status: response.statusCode, body: JSON.parse(response.body) };
};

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
	});
});

describe("a draft that cannot be made", () => {
	it("is refused while the text is not stored, and asks for the text", async () => {
		const messageId = await arrive();
		await store.message.update(messageId, {
			bodyStorageKey: `s3://bucket/accounts/${accountConfigId}/${account.accountId}/messages/${messageId}/body.eml`,
		});

		const { status, body } = await draft(messageId, { kind: "Reply" });

		assert.equal(status, 409);
		assert.equal(body.code, "message_text_pending");
		assert.equal(cued.length, 1);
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
