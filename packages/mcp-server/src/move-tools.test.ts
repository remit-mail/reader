import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { processOrganizeJob } from "@remit/account-worker/organize-job";
import { MCP_RULES_SCOPE } from "@remit/auth-service/scopes";
import type { MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MailboxSpecialUse, MessageStatus } from "@remit/domain-enums";
import { processMailboxManagement } from "@remit/imap-worker/mailbox-management";
import { processEvent } from "@remit/imap-worker/process";
import {
	openStore,
	type World,
} from "@remit/imap-worker/test-helpers/test-world";
import { noopLogger } from "@remit/logger";
import { silentLog } from "@remit/mailbox-service/test-helpers/test-store";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { testApi } from "./test-rule-deps.js";

const USER_ID = "move-user";

type MailboxEvent = Parameters<typeof processMailboxManagement>[0];

type ToolResult = {
	isError?: boolean;
	content: { type: string; text: string }[];
};

let store: Awaited<ReturnType<typeof openStore>>;
let mine: World;
let deps: McpDeps;
let inbox: MailboxItem;
let receipts: MailboxItem;

before(async () => {
	store = await openStore();
});

after(() => store.close());

beforeEach(async () => {
	mine = await store.world(deriveAccountConfigId(USER_ID));
	inbox = await mine.folder("INBOX");
	receipts = await mine.folder("Receipts");
	mine.queue.answer(async () => {
		const last = mine.queued().at(-1);
		if (last && String(last.type).startsWith("MAILBOX_")) {
			await processMailboxManagement(
				last as unknown as MailboxEvent,
				mine.ctx(),
				1,
			);
		}
		return {};
	});

	const { client } = mine;
	deps = {
		apiConfig: { publicOrigin: "https://mail.example.com" } as never,
		apiClient: testApi(client),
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

const callTool = async (
	name: string,
	args: Record<string, unknown>,
): Promise<ToolResult> => {
	const response = await createMcpHandler(
		{ userId: USER_ID, scopes: [MCP_RULES_SCOPE] },
		deps,
		false,
	)(
		new Request("http://reader.test/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
	);
	const body = (await response.json()) as { result: ToolResult };
	return body.result;
};

const callToolJson = async (
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
	const result = await callTool(name, args);
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text) as Record<string, unknown>;
};

const labelFolder = async (name: string): Promise<{ labelId: string }> =>
	(await callToolJson("create_label", { name })) as { labelId: string };

const listedIn = async (messageId: string) =>
	(await mine.client.message.placesOf([messageId]))[0]?.listedIn;

describe("move_messages", () => {
	it("moves messages into a folder through the mail app's move", async () => {
		const { messageId } = await mine.message(inbox);

		const moved = await callToolJson("move_messages", {
			messageIds: [messageId],
			mailboxId: receipts.mailboxId,
		});

		assert.equal(moved.moved, 1);
		assert.equal(await listedIn(messageId), receipts.mailboxId);
	});

	it("moves messages into a label's folder and tags them", async () => {
		const { messageId } = await mine.message(inbox);
		const { labelId } = await labelFolder("Newsletters");
		const mapped = await mine.client.labelMailbox.get(
			labelId,
			mine.account.accountId,
		);
		assert.ok(mapped);

		await callToolJson("move_messages", { messageIds: [messageId], labelId });

		assert.equal(await listedIn(messageId), mapped.mailboxId);
		const labels = await mine.client.messageLabel.listByMessageId(messageId);
		assert.deepEqual(
			labels.map((row) => row.labelId),
			[labelId],
		);
	});

	it("refuses a call that names both a folder and a label", async () => {
		const { messageId } = await mine.message(inbox);
		const result = await callTool("move_messages", {
			messageIds: [messageId],
			mailboxId: receipts.mailboxId,
			labelId: "some-label",
		});

		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not both/);
		assert.equal((await mine.row(messageId))?.mailboxId, inbox.mailboxId);
	});
});

describe("trash_messages", () => {
	it("leaves a message already in Trash untouched and names one that is gone", async () => {
		const trash = await mine.folder("Trash", {
			specialUse: MailboxSpecialUse.Trash,
		});
		const fresh = await mine.message(inbox);
		const trashed = await mine.message(trash);

		const result = await callToolJson("trash_messages", {
			messageIds: [fresh.messageId, trashed.messageId, "msg-gone"],
		});

		assert.equal(result.trashed, 1);
		assert.deepEqual(result.notMoved, ["msg-gone"]);
		assert.deepEqual(result.alreadyInTrash, [trashed.messageId]);
		assert.deepEqual(result.undo, [
			{
				messageIds: [fresh.messageId],
				fromMailboxId: inbox.mailboxId,
				toMailboxId: trash.mailboxId,
			},
		]);
		const kept = await mine.row(trashed.messageId);
		assert.equal(kept?.mailboxId, trash.mailboxId);
		assert.equal(kept?.uid, trashed.uid);
		assert.equal(kept?.status, MessageStatus.active);
		assert.equal(await listedIn(fresh.messageId), trash.mailboxId);
	});
});

describe("rescan_messages", () => {
	it("answers a stored message and a missing one on their own", async () => {
		const { messageId } = await mine.message(inbox);
		await mine.client.bodySync.syncBodies(
			[messageId],
			mine.account.accountId,
			mine.account.accountConfigId,
			{
				mailboxId: inbox.mailboxId,
				fullPath: inbox.fullPath,
				placement: "inbox",
				uidValidity: inbox.uidValidity,
				createdAt: inbox.createdAt,
				initialSyncCompletedAt: 1,
			},
			async () => mine.imap.connection(),
			{
				force: false,
				concurrency: 1,
				bytesInFlight: 64 * 1024 * 1024,
				isLastAttempt: true,
			},
		);
		const missing = "m".repeat(25);

		const result = await callToolJson("rescan_messages", {
			accountId: mine.account.accountId,
			messageIds: [messageId, missing],
		});

		assert.deepEqual(
			(result.successful as { messageId: string }[]).map(
				(success) => success.messageId,
			),
			[messageId],
		);
		assert.deepEqual(result.failed, [
			{ messageId: missing, code: "NotFound", retryable: false },
		]);
	});
});

describe("move_folder_messages", () => {
	const PAGE = 2;
	const MESSAGES = 7;

	interface MoveReport {
		jobs: Array<{ organizeJobId: string; state: string }>;
		stillMoving?: string;
	}

	let archive: MailboxItem;
	let time: number;

	/** Runs what the queue holds, one job at a time, as a self-hosted server does. */
	const runNext = async (): Promise<boolean> => {
		const next = mine.queue.sent.shift();
		if (!next) return false;
		if (next.body.type === "OrganizeJob") {
			await processOrganizeJob(next.body as never, noopLogger, {
				client: mine.client,
				pageSize: PAGE,
			});
		} else {
			await processEvent(next.body as never, mine.ctx(), 1);
		}
		return true;
	};

	const inFolder = async (mailbox: MailboxItem): Promise<number> =>
		(
			await mine.client.threadMessage.listByMailbox(
				deriveAccountConfigId(USER_ID),
				mailbox.mailboxId,
				{ excludeDeleted: true },
			)
		).items.length;

	beforeEach(async () => {
		time = 0;
		deps.moves = {
			budgetMs: 250,
			pollIntervalMs: 10,
			now: () => time,
			sleep: async (ms: number) => {
				time += ms;
				await runNext();
			},
		};
		archive = await mine.folder("Archive");
		for (let seeded = 0; seeded < MESSAGES; seeded += 1) {
			await mine.message(receipts);
		}
		mine.queue.sent.length = 0;
	});

	const moveReceipts = async (): Promise<MoveReport> =>
		(await callToolJson("move_folder_messages", {
			accountId: mine.account.accountId,
			sourceMailboxId: receipts.mailboxId,
			mailboxId: archive.mailboxId,
		})) as unknown as MoveReport;

	it("moves a folder in one job, page by page to its end", async () => {
		const report = await moveReceipts();

		const [{ organizeJobId: _, ...job }] = report.jobs;
		assert.deepEqual(job, {
			accountId: mine.account.accountId,
			sourceMailboxId: receipts.mailboxId,
			state: "Complete",
			appliedCount: MESSAGES,
			failedCount: 0,
		});
		assert.equal(report.stillMoving, undefined);
		assert.equal(await inFolder(receipts), 0);
		assert.equal(await inFolder(archive), MESSAGES);
	});

	it("returns when its time is up, and the job goes on by itself", async () => {
		deps.moves.budgetMs = 20;

		const report = await moveReceipts();

		assert.ok(report.stillMoving);
		while (await runNext());
		const job = await callToolJson("get_organize_job", {
			organizeJobId: report.jobs[0].organizeJobId,
		});
		assert.equal(job.state, "Complete");
		assert.equal(job.appliedCount, MESSAGES);
		assert.equal(await inFolder(archive), MESSAGES);
	});
});
