import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MailboxSpecialUse, MailboxSyncStatus } from "@remit/domain-enums";
import { processMailboxManagement } from "@remit/imap-worker/mailbox-management";
import { processEvent, type WorkerEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { eml, imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import { silentLog } from "@remit/mailbox-service/test-helpers/test-store";
import { MCP_READ_SCOPE, MCP_RULES_SCOPE } from "./auth/scopes.js";
import type { McpDeps } from "./deps.js";
import { createMcpHandler, type McpRequestHandler } from "./server.js";
import { testApi } from "./test-rule-deps.js";

const USER_ID = "folder-user";
const OTHER_USER_ID = "folder-other-user";

type Worker = "settles" | "stalls";
type MailboxEvent = Parameters<typeof processMailboxManagement>[0];

let store: Awaited<ReturnType<typeof openStore>>;
let mine: World;
let deps: McpDeps;
let worker: Worker;
let account: AccountItem;
let inbox: MailboxItem;
let receipts: MailboxItem;
let theirAccount: AccountItem;

const isMailboxEvent = (body: Record<string, unknown>): boolean =>
	String(body.type).startsWith("MAILBOX_");

const mailboxEvents = (): MailboxEvent[] =>
	mine
		.queued()
		.filter(isMailboxEvent)
		.map((body) => body as unknown as MailboxEvent);

const runWorker = (event: MailboxEvent, receiveCount = 1): Promise<void> =>
	processMailboxManagement(event, mine.ctx(), receiveCount, async () => 3);

const drainQueue = async (): Promise<void> => {
	for (const event of mailboxEvents()) await runWorker(event);
};

before(async () => {
	store = await openStore();
});

after(() => store.close());

beforeEach(async () => {
	const theirs = await store.world(deriveAccountConfigId(OTHER_USER_ID));
	theirAccount = theirs.account;
	await theirs.folder("Private");

	mine = await store.world(deriveAccountConfigId(USER_ID));
	account = mine.account;
	inbox = await mine.folder("INBOX");
	receipts = await mine.folder("Receipts");
	await mine.folder("Archive");

	worker = "settles";
	mine.queue.answer(async () => {
		const last = mine.queued().at(-1);
		if (worker === "settles" && last && isMailboxEvent(last)) {
			await runWorker(last as unknown as MailboxEvent);
		}
		if (worker === "settles" && last?.type === "MESSAGE_MOVE") {
			await processEvent(
				last as unknown as WorkerEvent,
				mine.ctx(),
				1,
				async () => 3,
			);
		}
		return {};
	});

	const { client } = mine;
	deps = {
		apiConfig: undefined as never,
		calendarClient: testApi(client),
		client,
		logger: silentLog,
		operatorClient: () => undefined as never,
		folders: {
			settleTimeoutMs: 100,
			pollIntervalMs: 10,
			sleep,
		},
		moves: { budgetMs: 100, pollIntervalMs: 10, sleep, now: Date.now },
	};
});

type RpcBody = {
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

type FolderState = {
	accountId: string;
	mailboxId: string;
	fullPath: string;
	syncStatus: string;
	pendingPath?: string;
	message?: string;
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

const organizer = (scopes: string[] = [MCP_RULES_SCOPE]) =>
	createMcpHandler({ userId: USER_ID, scopes }, deps, false);

const callTool = async (
	name: string,
	args: Record<string, unknown>,
): Promise<ToolResult> => {
	const body = await rpc(organizer(), "tools/call", { name, arguments: args });
	assert.equal(body.error, undefined, JSON.stringify(body.error));
	return body.result as unknown as ToolResult;
};

const callToolJson = async (
	name: string,
	args: Record<string, unknown>,
): Promise<FolderState> => {
	const result = await callTool(name, args);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text) as FolderState;
};

const refusalOf = async (
	name: string,
	args: Record<string, unknown>,
): Promise<string> => {
	const result = await callTool(name, args);
	assert.equal(result.isError, true, result.content[0]?.text);
	return result.content[0].text;
};

const toolNames = async (scopes: string[]): Promise<string[]> => {
	const body = await rpc(organizer(scopes), "tools/list");
	return (body.result as { tools: { name: string }[] }).tools
		.map((tool) => tool.name)
		.sort();
};

const foldersAt = async (fullPath: string): Promise<MailboxItem[]> =>
	(await store.client.mailbox.listAllByAccount(account.accountId)).filter(
		(folder) => folder.fullPath === fullPath,
	);

describe("the folder tools behind mail:rules", () => {
	it("are absent from a token without mail:rules", async () => {
		const names = await toolNames([MCP_READ_SCOPE]);
		assert.equal(names.includes("create_folder"), false);
		assert.equal(names.includes("rename_folder"), false);

		const body = await rpc(organizer([MCP_READ_SCOPE]), "tools/call", {
			name: "create_folder",
			arguments: { accountId: account.accountId, fullPath: "Projects" },
		});
		const result = body.result as {
			isError?: boolean;
			content: { text: string }[];
		};
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /Tool create_folder not found/);
		assert.equal(mailboxEvents().length, 0);
	});

	it("are listed for a token with mail:rules", async () => {
		const names = await toolNames([MCP_RULES_SCOPE]);
		assert.equal(names.includes("create_folder"), true);
		assert.equal(names.includes("rename_folder"), true);
	});
});

describe("create_folder", () => {
	it("returns the path the mail server confirmed", async () => {
		const created = await callToolJson("create_folder", {
			accountId: account.accountId,
			fullPath: "Projects/Acme",
		});

		assert.equal(created.fullPath, "Projects/Acme");
		assert.equal(created.syncStatus, MailboxSyncStatus.synced);
		assert.equal(mine.imap.hasFolder("Projects/Acme"), true);
		assert.deepEqual(
			mailboxEvents().map((event) => event.type),
			["MAILBOX_CREATE"],
		);
	});

	it("refuses an account the caller does not own", async () => {
		assert.match(
			await refusalOf("create_folder", {
				accountId: theirAccount.accountId,
				fullPath: "Planted",
			}),
			/not in account config\. Use an accountId and mailboxId from list_mailboxes\./,
		);
		assert.equal(mailboxEvents().length, 0);
		assert.deepEqual(
			(await store.client.mailbox.listAllByAccount(theirAccount.accountId)).map(
				(folder) => folder.fullPath,
			),
			["Private"],
		);
	});

	it("returns the pending state on timeout and resumes on retry without a second folder", async () => {
		worker = "stalls";
		const args = { accountId: account.accountId, fullPath: "Slow" };

		const first = await callToolJson("create_folder", args);
		assert.equal(first.syncStatus, MailboxSyncStatus.pending);
		assert.match(first.message ?? "", /Call create_folder again/);

		const second = await callToolJson("create_folder", args);
		assert.equal(second.mailboxId, first.mailboxId);
		assert.equal(second.syncStatus, MailboxSyncStatus.pending);

		await drainQueue();
		const settled = await callToolJson("create_folder", args);
		assert.equal(settled.mailboxId, first.mailboxId);
		assert.equal(settled.syncStatus, MailboxSyncStatus.synced);

		assert.equal(mailboxEvents().length, 1);
		assert.equal((await foldersAt("Slow")).length, 1);
		assert.equal(mine.imap.hasFolder("Slow"), true);
	});

	it("reports a create that will be retried as pending, and one that ran out of attempts as failed", async () => {
		worker = "stalls";
		const args = { accountId: account.accountId, fullPath: "Flaky" };
		await callToolJson("create_folder", args);
		const [event] = mailboxEvents();

		mine.imap.failNext.CREATE = new Error("Connection reset");
		await assert.rejects(runWorker(event, 1), /Connection reset/);
		const retrying = await callToolJson("create_folder", args);
		assert.equal(retrying.syncStatus, MailboxSyncStatus.pending);

		mine.imap.failNext.CREATE = new Error("Connection reset");
		await assert.rejects(runWorker(event, 3), /Connection reset/);
		assert.match(
			await refusalOf("create_folder", args),
			/“Flaky” was not created: Connection reset\./,
		);
	});
});

describe("rename_folder", () => {
	it("moves a folder under another parent and returns the confirmed path", async () => {
		const moved = await callToolJson("rename_folder", {
			accountId: account.accountId,
			mailboxId: receipts.mailboxId,
			fullPath: "Archive/Receipts",
		});

		assert.equal(moved.mailboxId, receipts.mailboxId);
		assert.equal(moved.fullPath, "Archive/Receipts");
		assert.equal(moved.syncStatus, MailboxSyncStatus.synced);
		assert.equal(mine.imap.hasFolder("Archive/Receipts"), true);
		assert.equal(mine.imap.hasFolder("Receipts"), false);
	});

	it("refuses to rename INBOX", async () => {
		assert.match(
			await refusalOf("rename_folder", {
				accountId: account.accountId,
				mailboxId: inbox.mailboxId,
				fullPath: "Old inbox",
			}),
			/The inbox can't be renamed\./,
		);
		assert.equal(mailboxEvents().length, 0);
	});

	it("returns the pending state on timeout and resumes on retry without renaming twice", async () => {
		worker = "stalls";
		const args = {
			accountId: account.accountId,
			mailboxId: receipts.mailboxId,
			fullPath: "Bills",
		};

		const first = await callToolJson("rename_folder", args);
		assert.equal(first.syncStatus, MailboxSyncStatus.pending);
		assert.equal(first.fullPath, "Receipts");
		assert.equal(first.pendingPath, "Bills");

		await callToolJson("rename_folder", args);
		assert.equal(mailboxEvents().length, 1);

		await drainQueue();
		const settled = await callToolJson("rename_folder", args);
		assert.equal(settled.fullPath, "Bills");
		assert.equal(settled.syncStatus, MailboxSyncStatus.synced);
		assert.equal(mailboxEvents().length, 1);
		assert.equal(mine.imap.hasFolder("Bills"), true);
	});
});

describe("delete_folder", () => {
	it("refuses a folder that still holds mail, naming the count", async () => {
		await mine.message(receipts);
		await mine.message(receipts);

		assert.match(
			await refusalOf("delete_folder", {
				accountId: account.accountId,
				mailboxId: receipts.mailboxId,
			}),
			/still holds 2 messages/,
		);
		assert.equal(mine.imap.hasFolder("Receipts"), true);
	});

	it("force trashes the mail, then deletes the folder", async () => {
		await mine.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		await mine.message(receipts);
		await mine.message(receipts);

		const deleted = await callTool("delete_folder", {
			accountId: account.accountId,
			mailboxId: receipts.mailboxId,
			force: true,
		});

		assert.notEqual(deleted.isError, true, deleted.content[0]?.text);
		assert.deepEqual(JSON.parse(deleted.content[0].text), { deleted: true });
		assert.equal(mine.imap.hasFolder("Receipts"), false);
		assert.equal(mine.imap.messages("Trash").length, 2);
	});

	it("force moves mail Remit never indexed to Trash, then deletes the folder", async () => {
		await mine.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		await mine.message(receipts);
		mine.imap.deliver("Receipts", eml({ "Message-ID": "<unindexed-1@x>" }));
		mine.imap.deliver("Receipts", eml({ "Message-ID": "<unindexed-2@x>" }));

		const deleted = await callTool("delete_folder", {
			accountId: account.accountId,
			mailboxId: receipts.mailboxId,
			force: true,
		});

		assert.notEqual(deleted.isError, true, deleted.content[0]?.text);
		assert.deepEqual(JSON.parse(deleted.content[0].text), { deleted: true });
		assert.equal(mine.imap.hasFolder("Receipts"), false);
		const trashed = mine.imap
			.messages("Trash")
			.map((message) => message.messageIdHeader);
		assert.equal(trashed.length, 3);
		assert.ok(trashed.includes("<unindexed-1@x>"));
		assert.ok(trashed.includes("<unindexed-2@x>"));
	});

	it("fails the force delete and keeps the folder when the server refuses the move", async () => {
		await mine.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		mine.imap.deliver("Receipts", eml({ "Message-ID": "<unindexed@x>" }));
		mine.imap.failNext.MOVE = imapError("NOPERM", "Permission denied");

		assert.match(
			await refusalOf("delete_folder", {
				accountId: account.accountId,
				mailboxId: receipts.mailboxId,
				force: true,
			}),
			/refused to delete “Receipts”: Moving the mail in “Receipts” to “Trash” failed: Permission denied/,
		);
		assert.equal(mine.imap.hasFolder("Receipts"), true);
		assert.equal(mine.imap.messages("Receipts").length, 1);
		assert.deepEqual(mine.imap.commands("DELETE"), []);
	});

	it("marks the folder failed and keeps it when the server has no Trash to move into", async () => {
		await mine.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		mine.imap.removeFolder("Trash");
		mine.imap.deliver("Receipts", eml({ "Message-ID": "<unindexed@x>" }));

		assert.match(
			await refusalOf("delete_folder", {
				accountId: account.accountId,
				mailboxId: receipts.mailboxId,
				force: true,
			}),
			/refused to delete “Receipts”: Moving the mail in “Receipts” to “Trash” failed/,
		);
		const [kept] = await foldersAt("Receipts");
		assert.equal(kept?.syncStatus, MailboxSyncStatus.failed);
		assert.equal(mine.imap.messages("Receipts").length, 1);
		assert.deepEqual(mine.imap.commands("DELETE"), []);
	});
});
