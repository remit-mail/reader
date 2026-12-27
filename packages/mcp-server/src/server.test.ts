import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { catalogues } from "@remit/api-openapi-spec/mcp-tools";
import {
	MCP_ACCOUNT_SCOPE,
	MCP_OPERATOR_SCOPE,
	MCP_READ_SCOPE,
	MCP_SCOPES,
	MCP_SEND_SCOPE,
} from "@remit/auth-service/scopes";
import { OpenAPISpec } from "@remit/backend/api";
import { handlers } from "@remit/backend/handlers";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
	BodySyncService,
	OutboxAttachmentService,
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
import { createMcpHandler, type McpRequestHandler } from "./server.js";
import { ruleDeps, testClient } from "./test-rule-deps.js";

const USER_ID = "mcp-user";
const OTHER_USER_ID = "mcp-other-user";

type Seeded = {
	account: AccountItem;
	inbox: MailboxItem;
	archive: MailboxItem;
	invoiceId: string;
	holidayId: string;
};

let store: Store;
let storage: StorageService;
let deps: McpDeps;
const rearmed: string[] = [];
let mine: Seeded;
let theirs: Seeded;

const deliver = async (
	imap: FakeImapServer,
	account: AccountItem,
	mailbox: MailboxItem,
	headers: Record<string, string>,
	body: string,
): Promise<string> => {
	const raw = eml(headers, body);
	const messageId = await arriveAt(store, imap, account, mailbox, raw);
	await storeBody(store, storage, account, messageId, raw);
	return messageId;
};

const seedUser = async (userId: string, label: string): Promise<Seeded> => {
	const imap = new FakeImapServer();
	const account = await seedAccount(store, {
		accountConfigId: deriveAccountConfigId(userId),
		username: `${label}@example.com`,
		email: `${label}@example.com`,
	});
	const inbox = await seedMailbox(store, account, "INBOX");
	const archive = await seedMailbox(store, account, "Archive", {
		specialUse: "Archive",
	});
	imap.addFolder("INBOX");
	imap.addFolder("Archive");
	const invoiceId = await deliver(
		imap,
		account,
		inbox,
		{
			"Message-ID": `<invoice-${label}@example.com>`,
			"In-Reply-To": "<grandparent@example.com>",
			References: `<root@example.com> <invoice-${label}@example.com> <grandparent@example.com>`,
			From: `Billing <billing@${label}.example>`,
			Subject: `${label} quarterly invoice`,
		},
		`Hello ${label}, your invoice is attached.`,
	);
	const holidayId = await deliver(
		imap,
		account,
		archive,
		{
			"Message-ID": `<holiday-${label}@example.com>`,
			From: `Friend <friend@${label}.example>`,
			Subject: `${label} holiday plans`,
		},
		`See you at the lake, ${label}.`,
	);
	return { account, inbox, archive, invoiceId, holidayId };
};

before(async () => {
	store = await openStore();
	storage = store.storage();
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
		{
			requestBodySync: async ({ messageId }) => {
				rearmed.push(messageId);
			},
		},
	);
	deps = {
		apiConfig: {
			publicOrigin: "https://reader.test",
			textMemoryBytes: 1024 * 1024,
		} as never,
		logger: silentLog,
		...ruleDeps(client),
	};
	mine = await seedUser(USER_ID, "mine");
	theirs = await seedUser(OTHER_USER_ID, "theirs");
});

after(async () => {
	await store.close();
});

type RpcBody = {
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

const rpc = async (
	handler: McpRequestHandler,
	method: string,
	params?: unknown,
): Promise<RpcBody> => {
	const response = await handler(
		new Request("http://reader.test/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
	);
	assert.equal(response.status, 200);
	return (await response.json()) as RpcBody;
};

const reader = () =>
	createMcpHandler({ userId: USER_ID, scopes: [MCP_READ_SCOPE] }, deps, false);

const toolNames = async (
	scopes: readonly string[],
	operator: boolean,
): Promise<string[]> => {
	const body = await rpc(
		createMcpHandler({ userId: USER_ID, scopes }, deps, operator),
		"tools/list",
	);
	return (
		(body.result as { tools: { name: string }[] } | undefined)?.tools ?? []
	)
		.map((tool) => tool.name)
		.sort();
};

const callTool = async (
	name: string,
	args: Record<string, unknown> = {},
	handler: McpRequestHandler = reader(),
): Promise<ToolResult> => {
	const body = await rpc(handler, "tools/call", { name, arguments: args });
	assert.equal(body.error, undefined, JSON.stringify(body.error));
	return body.result as unknown as ToolResult;
};

const callToolJson = async <T>(
	name: string,
	args: Record<string, unknown> = {},
	handler: McpRequestHandler = reader(),
): Promise<T> => {
	const result = await callTool(name, args, handler);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text) as T;
};

type ThreadPage = { items: { threadId: string; messageId: string }[] };

const messageIds = (page: ThreadPage): string[] =>
	page.items.map((item) => item.messageId).sort();

describe("the read tools behind mail:read", () => {
	it("lists the read tools for a token with mail:read", async () => {
		const body = await rpc(reader(), "tools/list");
		const tools = (body.result as { tools: { name: string }[] }).tools;
		assert.deepEqual(tools.map((tool) => tool.name).sort(), [
			"classifier_stats",
			"get_attachment",
			"get_export",
			"get_message",
			"get_outbox_message",
			"get_raw_message",
			"get_thread",
			"list_labels",
			"list_mailboxes",
			"list_outbox_messages",
			"list_quarantine",
			"list_threads",
			"list_vip_suggestions",
			"preview_organize",
			"search_addresses",
			"search_threads",
		]);
	});

	it("refuses a read tool to an account-only token", async () => {
		const accountOnly = createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_ACCOUNT_SCOPE] },
			deps,
			false,
		);
		for (const name of ["list_quarantine", "get_export"]) {
			const body = await rpc(accountOnly, "tools/call", {
				name,
				arguments: {},
			});
			const result = body.result as ToolResult;
			assert.equal(result.isError, true);
			assert.match(
				result.content[0]?.text ?? "",
				new RegExp(`tool ${name} not found`, "i"),
			);
		}
	});
});

describe("the tool of an operation", () => {
	// These tools do something else than the operation under them: two never erase,
	// the first call for Trash only counts, and the first two ask for the calendar
	// permission themselves once there is a change to show.
	const OTHER_PERMISSION = [
		"AccountOpenChangeOperations_listAccountOpenChanges delete_account",
		"AccountOpenChangeOperations_listAccountOpenChanges disconnect_sign_in",
		"MailboxDetailOperations_deleteMailbox delete_folder",
		"MessageBulkOperations_deleteMessages trash_messages",
		"TrashOperations_getTrash empty_trash",
	];

	const marksOf = new Map(
		Object.values(OpenAPISpec.paths ?? {})
			.flatMap((item) =>
				Object.values((item ?? {}) as Record<string, Record<string, unknown>>),
			)
			.map((marks) => [marks.operationId, marks]),
	);
	/** Every operation this server runs, with the tools that do it. */
	const operations = catalogues["RemitImap.RemitApi"].tools
		.filter(({ binding }) => binding.operationId in handlers)
		.map(({ name, binding: { operationId } }) => {
			const marks = marksOf.get(operationId) ?? {};
			return {
				operationId,
				tools: String(marks["x-remit-tool"] ?? name).split(" "),
				needed: String(marks["x-remit-scope"]).split(" "),
			};
		});

	it("exists for every operation the contract doesn't keep off the tools", async () => {
		const all = await toolNames([...MCP_SCOPES, MCP_OPERATOR_SCOPE], true);
		assert.deepEqual(
			operations.filter(({ tools }) => !tools.every((t) => all.includes(t))),
			[],
		);
	});

	it("is missing for the connected apps, whatever a token holds", async () => {
		const all = await toolNames([...MCP_SCOPES, MCP_OPERATOR_SCOPE], true);
		assert.deepEqual(
			all.filter((tool) => /connected_app|disconnect_app/.test(tool)),
			[],
		);
	});

	it("asks for the permission the contract gives the operation", async () => {
		const different: string[] = [];
		for (const { operationId, tools, needed } of operations) {
			const opened = await toolNames(needed, true);
			const openedWithLess = await Promise.all(
				needed.map((scope) =>
					toolNames(
						needed.filter((other) => other !== scope),
						true,
					),
				),
			);
			for (const tool of tools) {
				if (!opened.includes(tool) || openedWithLess.flat().includes(tool)) {
					different.push(`${operationId} ${tool}`);
				}
			}
		}
		assert.deepEqual(different.sort(), OTHER_PERMISSION);
	});
});

describe("the operator tools", () => {
	it("registers them only when the scope and current operator check both hold", async () => {
		assert.deepEqual(await toolNames([MCP_OPERATOR_SCOPE], false), []);
		assert.deepEqual(await toolNames([], true), []);
		assert.deepEqual(await toolNames([MCP_OPERATOR_SCOPE], true), [
			"clear_classification_default",
			"clear_tenant_classification",
			"disable_person",
			"enable_person",
			"get_classification_default",
			"get_tenant_settings",
			"invite_person",
			"list_audit",
			"list_people",
			"reset_person_factors",
			"revoke_invite",
			"set_classification_default",
			"sign_out_person",
			"update_tenant_settings",
		]);
	});
});

describe("list_mailboxes", () => {
	it("lists only the caller's accounts and their folders", async () => {
		const result = await callToolJson<{
			accounts: { accountId: string; mailboxes: { mailboxId: string }[] }[];
		}>("list_mailboxes");
		assert.deepEqual(
			result.accounts.map((account) => account.accountId),
			[mine.account.accountId],
		);
		assert.deepEqual(
			result.accounts[0].mailboxes.map((mailbox) => mailbox.mailboxId).sort(),
			[mine.inbox.mailboxId, mine.archive.mailboxId].sort(),
		);
	});
});

describe("list_threads", () => {
	it("lists one folder", async () => {
		const page = await callToolJson<ThreadPage>("list_threads", {
			mailboxId: mine.archive.mailboxId,
		});
		assert.deepEqual(messageIds(page), [mine.holidayId]);
	});

	it("lists nothing from another user's folder", async () => {
		const page = await callToolJson<ThreadPage>("list_threads", {
			mailboxId: theirs.inbox.mailboxId,
		});
		assert.deepEqual(page.items, []);
	});
});

describe("search_threads", () => {
	it("finds the caller's mail across folders and never another user's", async () => {
		const page = await callToolJson<ThreadPage>("search_threads", {
			query: "holiday",
		});
		assert.deepEqual(messageIds(page), [mine.holidayId]);
	});

	it("narrows to one folder", async () => {
		const page = await callToolJson<ThreadPage>("search_threads", {
			query: "mine",
			mailboxId: mine.inbox.mailboxId,
		});
		assert.deepEqual(messageIds(page), [mine.invoiceId]);
	});
});

describe("get_thread", () => {
	it("returns the conversation's messages", async () => {
		const listed = await callToolJson<ThreadPage>("list_threads", {
			mailboxId: mine.inbox.mailboxId,
		});
		const page = await callToolJson<ThreadPage>("get_thread", {
			threadId: listed.items[0].threadId,
		});
		assert.deepEqual(messageIds(page), [mine.invoiceId]);
	});

	it("returns nothing for another user's thread", async () => {
		const [row] = await store.threadMessage.findAllByMessageId(
			theirs.account.accountConfigId,
			theirs.invoiceId,
		);
		const page = await callToolJson<ThreadPage>("get_thread", {
			threadId: row.threadId,
		});
		assert.deepEqual(page.items, []);
	});
});

describe("get_message", () => {
	it("returns the envelope and the plain-text body from storage", async () => {
		const message = await callToolJson<{
			messageId: string;
			mailboxId: string;
			subject: string;
			from: { email: string }[];
			bodyAvailable: boolean;
			bodyText: string;
			truncated: boolean;
		}>("get_message", { messageId: mine.invoiceId });
		assert.equal(message.messageId, mine.invoiceId);
		assert.equal(message.mailboxId, mine.inbox.mailboxId);
		assert.equal(message.subject, "mine quarterly invoice");
		assert.deepEqual(
			message.from.map((address) => address.email),
			["billing@mine.example"],
		);
		assert.equal(message.bodyAvailable, true);
		assert.equal(
			message.bodyText.trim(),
			"Hello mine, your invoice is attached.",
		);
		assert.equal(message.truncated, false);
	});

	it("re-arms the body sync when the stored body is missing", async () => {
		const userId = "mcp-missing-body-user";
		const imap = new FakeImapServer();
		const account = await seedAccount(store, {
			accountConfigId: deriveAccountConfigId(userId),
			username: "missing@example.com",
			email: "missing@example.com",
		});
		const inbox = await seedMailbox(store, account, "INBOX");
		imap.addFolder("INBOX");
		const messageId = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ "Message-ID": "<missing@example.com>" }, "never stored"),
		);
		const stored = await store.message.get(mine.invoiceId);
		await store.message.update(messageId, {
			bodyStorageKey: stored.bodyStorageKey?.replace(mine.invoiceId, messageId),
		});

		const handler = createMcpHandler(
			{ userId, scopes: [MCP_READ_SCOPE] },
			deps,
			false,
		);
		const body = await rpc(handler, "tools/call", {
			name: "get_message",
			arguments: { messageId },
		});
		const result = body.result as unknown as ToolResult;
		assert.notEqual(result.isError, true, result.content[0]?.text);
		const message = JSON.parse(result.content[0].text) as {
			bodyAvailable: boolean;
			bodyText?: string;
		};
		assert.equal(message.bodyAvailable, false);
		assert.equal(message.bodyText, undefined);
		assert.deepEqual(rearmed, [messageId]);
	});

	it("gives a reply to a reply the whole References chain once, in order", async () => {
		const { reply } = await callToolJson<{
			reply: { inReplyTo: string; references: string[] };
		}>("get_message", { messageId: mine.invoiceId });
		assert.deepEqual(reply, {
			inReplyTo: "<invoice-mine@example.com>",
			references: [
				"root@example.com",
				"grandparent@example.com",
				"invoice-mine@example.com",
			],
		});
	});

	it("refuses another user's message as not found", async () => {
		const result = await callTool("get_message", {
			messageId: theirs.invoiceId,
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not found/i);
	});
});

describe("oversized MCP requests", () => {
	for (const declared of [true, false]) {
		it(`names the byte limit for a ${declared ? "declared" : "streamed"} oversized body`, async () => {
			const handler = createMcpHandler(
				{ userId: USER_ID, scopes: [] },
				deps,
				false,
			);
			const response = await handler(
				new Request("https://mcp.remit.test/mcp", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
						...(declared && { "content-length": "7056045" }),
					},
					body: declared ? "{}" : new Uint8Array(7056045),
				}),
			);
			assert.equal(response.status, 413);
			const { error } = (await response.json()) as RpcBody;
			assert.match(error?.message ?? "", /must not exceed 7056044 bytes/);
		});
	}
});

describe("mint_outbox_attachment", () => {
	it("stores the inline bytes that complete then confirms", async () => {
		const draft = await store.outboxMessage.create({
			accountId: mine.account.accountId,
			accountConfigId: mine.account.accountConfigId,
			fromAddress: "mine@example.com",
			toAddresses: ["recipient@example.com"],
			messageIdValue: "<draft@example.com>",
			status: OutboxMessageStatus.draft,
		});
		const outboxAttachment = new OutboxAttachmentService({
			outboxMessageService: store.outboxMessage,
			outboxAttachmentService: store.outboxAttachment,
			storage,
		});
		const handler = createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_SEND_SCOPE] },
			{
				...deps,
				apiConfig: {
					contentDeliveryDomain: "content.remit.test",
					auth: { mode: "GatewayAuthorizer" },
				} as never,
				client: { ...deps.client, outboxAttachment },
			},
			false,
		);
		const content = Buffer.from("quarterly figures\n");

		const malformed = await callTool(
			"mint_outbox_attachment",
			{
				outboxMessageId: draft.outboxMessageId,
				filename: "figures.txt",
				contentType: "text/plain",
				contentBase64: "YWJj=ZGVm",
			},
			handler,
		);
		assert.equal(malformed.isError, true);
		assert.deepEqual(
			await outboxAttachment.listFor(
				mine.account.accountConfigId,
				draft.outboxMessageId,
			),
			[],
		);

		const minted = await callToolJson<{
			outboxAttachmentId: string;
			uploadUrl?: string;
		}>(
			"mint_outbox_attachment",
			{
				outboxMessageId: draft.outboxMessageId,
				filename: "figures.txt",
				contentType: "text/plain",
				contentBase64: content.toString("base64"),
			},
			handler,
		);
		assert.equal(minted.uploadUrl, undefined);
		const completed = await callToolJson<{ state: string }>(
			"complete_outbox_attachment",
			{
				outboxMessageId: draft.outboxMessageId,
				outboxAttachmentId: minted.outboxAttachmentId,
			},
			handler,
		);

		assert.equal(completed.state, "Stored");
		const [sent] = await outboxAttachment.contentsFor(
			mine.account.accountConfigId,
			mine.account.accountId,
			draft.outboxMessageId,
		);
		assert.deepEqual(sent.content, content);
	});
});
