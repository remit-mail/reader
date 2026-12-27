import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MCP_READ_SCOPE, MCP_SEND_SCOPE } from "@remit/auth-service/scopes";
import type { AccountItem, OutboxMessageItem } from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
	BodySyncService,
	OutboxAttachmentService,
	OutboxQueueService,
	SyncWarningService,
} from "@remit/mailbox-service";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	arriveAt,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	spamConfigFor,
	storeBody,
} from "@remit/mailbox-service/test-helpers/test-store";
import type { StorageService } from "@remit/storage-service";
import type { McpDeps } from "./deps.js";
import { MCP_ATTACHMENT_MAX_BYTES } from "./mail-tools.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { ruleDeps, testClient } from "./test-rule-deps.js";

const USER_ID = "mcp-writer";
const accountConfigId = deriveAccountConfigId(USER_ID);

let store: Store;
let storage: StorageService;
let account: AccountItem;
let messageId: string;
let sends: RecordingQueue;
let deps: McpDeps;

before(async () => {
	store = await openStore();
	storage = store.storage();
	sends = recordingQueue();
	const outboxAttachment = new OutboxAttachmentService({
		outboxMessageService: store.outboxMessage,
		outboxAttachmentService: store.outboxAttachment,
		storage,
	});
	const client = testClient(
		store,
		recordingQueue(),
		storage,
		new BodySyncService(
			store.message,
			storage,
			store.threadMessage,
			store.address,
			store.mailboxSpecialUse,
			store.envelope,
			new SyncWarningService(store.syncWarning),
			spamConfigFor(store),
			Number.POSITIVE_INFINITY,
			silentLog,
		),
		{ requestBodySync: async () => {} },
	);
	deps = {
		apiConfig: {
			publicOrigin: "https://reader.test",
			contentDeliveryDomain: "content.remit.test",
			auth: { mode: "GatewayAuthorizer" },
			textMemoryBytes: 1024 * 1024,
		} as never,
		logger: silentLog,
		...ruleDeps({
			...client,
			outboxAttachment,
			outboxQueue: new OutboxQueueService({
				outboxMessageService: store.outboxMessage,
				outboxAttachmentService: outboxAttachment,
				outboxSchedulingPartService: store.outboxSchedulingPart,
				accountService: store.account,
				queue: sends,
			}),
		}),
	};

	account = await seedAccount(store, {
		accountConfigId,
		username: "me@example.com",
		email: "me@example.com",
	});
	await store.accountSetting.upsert({
		accountConfigId,
		name: composeSettingName("AccountSignaturePlainText", account.accountId),
		value: { kind: "String", value: "Me, Accounts" },
	});
	const inbox = await seedMailbox(store, account, "INBOX");
	const imap = new FakeImapServer();
	imap.addFolder("INBOX");
	const raw = eml(
		{
			"Message-ID": "<lunch@example.com>",
			From: "Dana <dana@example.com>",
			Subject: "Lunch",
			"Content-Type": 'multipart/mixed; boundary="b"',
		},
		[
			"--b",
			"Content-Type: text/plain",
			"",
			"Thursday?",
			"--b",
			"Content-Type: application/pdf",
			'Content-Disposition: attachment; filename="menu.pdf"',
			"",
			"%PDF",
			"--b--",
			"",
		].join("\r\n"),
	);
	messageId = await arriveAt(store, imap, account, inbox, raw, {
		type: "multipart/mixed",
		childNodes: [
			{ part: "1", type: "text/plain", size: 9 },
			{
				part: "2",
				type: "application/pdf",
				size: 4,
				disposition: "attachment",
				dispositionParameters: { filename: "menu.pdf" },
			},
		],
	});
	await storeBody(store, storage, account, messageId, raw);
});

after(() => store.close());

const handlerFor = (...scopes: string[]) =>
	createMcpHandler({ userId: USER_ID, scopes }, deps, false);

const call = (name: string, args: Record<string, unknown>) =>
	callTool(handlerFor(MCP_READ_SCOPE, MCP_SEND_SCOPE), name, args);

const answerOf = async (made: ReturnType<typeof callTool>) => {
	const result = await made;
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text);
};

const refusalOf = async (made: ReturnType<typeof callTool>) => {
	const result = await made;
	assert.equal(result.isError, true, result.content[0]?.text);
	return result.content[0].text;
};

const outgoing = (status: OutboxMessageItem["status"]) =>
	store.outboxMessage.create({
		accountId: account.accountId,
		accountConfigId,
		fromAddress: "me@example.com",
		toAddresses: ["dana@example.com"],
		messageIdValue: "<out@example.com>",
		status,
	});

describe("writing over MCP", () => {
	it("drafts a reply with its signature and quote in one call, and sends nothing", async () => {
		const draft = await answerOf(
			call("create_message_draft", {
				messageId,
				kind: "Reply",
				textBody: "Yes.",
			}),
		);

		assert.equal(draft.status, "draft");
		assert.deepEqual(draft.toAddresses, ["dana@example.com"]);
		assert.match(
			draft.textBody,
			/^Yes\.\n\n-- \nMe, Accounts\n\nOn .+ wrote:\n> Thursday\?$/,
		);
		assert.deepEqual(sends.sent, []);
	});

	it("quotes no mail to a token that may only send", async () => {
		const sender = handlerFor(MCP_SEND_SCOPE);

		assert.match(
			await refusalOf(
				callTool(sender, "create_message_draft", { messageId, kind: "Reply" }),
			),
			/tool create_message_draft not found/i,
		);
	});

	it("brings the attachments of a forward", async () => {
		const draft = await answerOf(
			call("create_message_draft", {
				messageId,
				kind: "Forward",
				toAddresses: ["kim@example.com"],
			}),
		);

		assert.match(draft.textBody, /Forwarded message/);
		assert.deepEqual(
			draft.attachments.map(({ filename }: { filename: string }) => filename),
			["menu.pdf"],
		);
		assert.deepEqual(draft.attachmentsLeftBehind, []);
	});

	it("signs a new message when it is asked to", async () => {
		const input = {
			accountId: account.accountId,
			toAddresses: ["dana@example.com"],
			textBody: "Hello",
			htmlBody: "<p>Hello</p>",
		};
		const plain = await answerOf(call("create_outbox_message", input));
		const signed = await answerOf(
			call("create_outbox_message", { ...input, addSignature: true }),
		);

		assert.equal(plain.textBody, "Hello");
		assert.equal(signed.textBody, "Hello\n\n-- \nMe, Accounts");
		assert.equal(
			signed.htmlBody,
			"<p>Hello</p><p></p><p>-- </p><p>Me, Accounts</p>",
		);
	});

	it("signs a mail with only HTML in its HTML alone", async () => {
		const signed = await answerOf(
			call("create_outbox_message", {
				accountId: account.accountId,
				toAddresses: ["dana@example.com"],
				htmlBody: "<p>Hello</p>",
				addSignature: true,
			}),
		);

		assert.equal(signed.textBody, undefined);
		assert.match(signed.htmlBody, /<p>Me, Accounts<\/p>$/);
	});

	it("shows drafts to a token that may only read, and no way to change them", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
		const reader = handlerFor(MCP_READ_SCOPE);

		const read = await answerOf(
			callTool(reader, "get_outbox_message", { outboxMessageId }),
		);
		assert.equal(read.status, "draft");
		assert.match(
			await refusalOf(
				callTool(reader, "send_outbox_message", { outboxMessageId }),
			),
			/tool send_outbox_message not found/i,
		);
	});
});

describe("sending over MCP", () => {
	it("refuses to change or send a mail that may have arrived, and says why", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
		const file = {
			outboxMessageId,
			filename: "scan.pdf",
			contentType: "application/pdf",
		};
		const { outboxAttachmentId } = await answerOf(
			call("mint_outbox_attachment", { ...file, contentBase64: "YWJj" }),
		);
		await store.outboxMessage.update(accountConfigId, outboxMessageId, {
			status: OutboxMessageStatus.unfiled,
			lastError: "The connection dropped.",
		});
		const read = () =>
			answerOf(call("get_outbox_message", { outboxMessageId }));
		const before = await read();
		assert.equal(before.attachments.length, 1);
		sends.sent.length = 0;

		const refusal =
			/may already have arrived.+The connection dropped\..+from the Outbox in the app.+Do not write it again/;
		assert.match(
			await refusalOf(
				call("update_outbox_message", {
					outboxMessageId,
					subject: "Corrected",
					attachmentIds: [],
				}),
			),
			refusal,
		);
		for (const [name, input] of [
			["mint_outbox_attachment", { ...file, contentBase64: "YWJj" }],
			["mint_outbox_attachment", { ...file, sizeBytes: 3 }],
			["complete_outbox_attachment", { outboxMessageId, outboxAttachmentId }],
		] as const)
			assert.match(await refusalOf(call(name, input)), refusal);
		assert.deepEqual(await read(), before);
		assert.match(
			await refusalOf(call("send_outbox_message", { outboxMessageId })),
			refusal,
		);
		assert.deepEqual(sends.sent, []);
	});

	it("says which file holds up a send", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
		await answerOf(
			call("mint_outbox_attachment", {
				outboxMessageId,
				filename: "scan.pdf",
				contentType: "application/pdf",
				sizeBytes: 3,
			}),
		);

		assert.match(
			await refusalOf(call("send_outbox_message", { outboxMessageId })),
			/"scan\.pdf" has not finished uploading/,
		);
	});

	it("sends a draft once and refuses the repeat", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
		sends.sent.length = 0;

		await answerOf(call("send_outbox_message", { outboxMessageId }));
		await refusalOf(call("send_outbox_message", { outboxMessageId }));
		assert.equal(sends.sent.length, 1);

		await store.outboxMessage.delete(accountConfigId, outboxMessageId);
		for (const name of ["send_outbox_message", "get_outbox_message"]) {
			assert.match(
				await refusalOf(call(name, { outboxMessageId })),
				/Look in Sent before writing it again/,
			);
		}
	});

	describe("a forward that has nothing of its original in it", () => {
		const forward = async () => {
			const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
			await store.outboxMessage.update(accountConfigId, outboxMessageId, {
				missingOriginalId: messageId,
			});
			sends.sent.length = 0;
			return outboxMessageId;
		};

		it("stays refused after new text, and goes out once null says the original is in it", async () => {
			const outboxMessageId = await forward();

			const edited = await answerOf(
				call("update_outbox_message", { outboxMessageId, textBody: "FYI" }),
			);
			assert.equal(edited.missingOriginalId, messageId);
			assert.match(
				await refusalOf(call("send_outbox_message", { outboxMessageId })),
				/The forwarded mail is not completely in this draft/,
			);
			assert.deepEqual(sends.sent, []);

			const quoted = await answerOf(
				call("update_outbox_message", {
					outboxMessageId,
					textBody: "FYI\n\n> Thursday?",
					missingOriginalId: null,
				}),
			);
			assert.equal(quoted.missingOriginalId, undefined);
			await answerOf(call("send_outbox_message", { outboxMessageId }));
			assert.equal(sends.sent.length, 1);
		});

		it("goes out without it when the person chose that", async () => {
			const outboxMessageId = await forward();

			const sent = await answerOf(
				call("send_outbox_message", { outboxMessageId, withoutOriginal: true }),
			);

			assert.equal(sent.status, OutboxMessageStatus.queued);
			assert.equal(sends.sent.length, 1);
		});
	});
});

describe("attaching a file larger than one call takes", () => {
	it("reserves room and says where to upload it, whole", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);
		const content = Buffer.alloc(MCP_ATTACHMENT_MAX_BYTES + 3, "ab");

		const { outboxAttachmentId, uploadUrl } = await answerOf(
			call("mint_outbox_attachment", {
				outboxMessageId,
				filename: "scan.pdf",
				contentType: "application/pdf",
				sizeBytes: content.byteLength,
			}),
		);
		assert.equal(
			new URL(uploadUrl).searchParams.get("max"),
			String(content.byteLength),
		);
		await storage.storeOutboxAttachment({
			accountConfigId,
			accountId: account.accountId,
			outboxMessageId,
			outboxAttachmentId,
			content,
		});
		const completed = await answerOf(
			call("complete_outbox_attachment", {
				outboxMessageId,
				outboxAttachmentId,
			}),
		);

		assert.equal(completed.state, "Stored");
		assert.equal(completed.sizeBytes, content.byteLength);
	});

	it("takes a file of 5 MiB in the call itself", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);

		const stored = await answerOf(
			call("mint_outbox_attachment", {
				outboxMessageId,
				filename: "scan.pdf",
				contentType: "application/pdf",
				contentBase64: Buffer.alloc(MCP_ATTACHMENT_MAX_BYTES).toString(
					"base64",
				),
			}),
		);

		assert.equal(stored.sizeBytes, MCP_ATTACHMENT_MAX_BYTES);
	});

	it("refuses content that is only part of the size it names", async () => {
		const { outboxMessageId } = await outgoing(OutboxMessageStatus.draft);

		assert.match(
			await refusalOf(
				call("mint_outbox_attachment", {
					outboxMessageId,
					filename: "scan.pdf",
					contentType: "application/pdf",
					sizeBytes: 10,
					contentBase64: "YWJj",
				}),
			),
			/holds 3 of 10 bytes/,
		);
	});
});
