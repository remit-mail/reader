import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { MailboxManagementService } from "./mailbox-management.js";
import {
	type FolderDeleteRequest,
	fifoMailboxManagement,
	MailboxQueueService,
} from "./mailbox-queue.js";
import {
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
} from "./test-helpers/test-store.js";

let store: Store;
let capture: RecordingQueue;
let queue: RecordedMessage[];
let account: AccountItem;
let receipts: MailboxItem;

beforeEach(async () => {
	capture = recordingQueue();
	queue = capture.sent;
	store = await openStore();
	account = await seedAccount(store);
	receipts = await seedMailbox(store, account, "Receipts");
});

afterEach(async () => {
	await store.close();
});

const markAs = (syncStatus: MailboxItem["syncStatus"], pendingPath?: string) =>
	store.mailbox.transition(account.accountId, receipts.mailboxId, {
		from: [MailboxSyncStatus.synced],
		to: syncStatus,
		set: pendingPath ? { pendingPath } : {},
	});

const requestDelete = (request: FolderDeleteRequest = { permanent: true }) =>
	new MailboxQueueService({
		mailboxService: store.mailbox,
		enqueue: fifoMailboxManagement(capture.fifo),
	}).deleteMailbox(receipts.mailboxId, account.accountId, request);

const current = () => store.mailbox.get(account.accountId, receipts.mailboxId);

const management = () =>
	new MailboxManagementService(store.mailbox, store.message);

describe("MailboxQueueService.deleteMailbox records the intent", () => {
	it("records deleting and enqueues one DELETE naming the server's folder", async () => {
		await requestDelete();

		assert.equal((await current()).syncStatus, MailboxSyncStatus.deleting);
		assert.deepEqual(
			queue.map(({ body }) => ({
				path: body.path,
				uidValidity: body.uidValidity,
			})),
			[{ path: "Receipts", uidValidity: receipts.uidValidity }],
		);
	});

	for (const { request, lastUid } of [
		{ request: { permanent: true }, lastUid: 40 },
		{ request: { moveMailTo: "Trash" }, lastUid: 40 },
		{ request: {}, lastUid: undefined },
	]) {
		it(`says that the mail up to ${lastUid} goes, on ${JSON.stringify(request)}`, async () => {
			await store.mailbox.update(account.accountId, receipts.mailboxId, {
				highWaterMarkUid: 40,
			});

			await requestDelete(request);

			assert.equal(queue[0].body.lastUid, lastUid);
			assert.equal(queue[0].body.requireEmpty, true);
		});
	}

	it("answers a 409 and records nothing when the folder holds more than was confirmed", async () => {
		await store.mailbox.update(account.accountId, receipts.mailboxId, {
			messageCount: 3,
		});

		await assert.rejects(
			requestDelete({ permanent: true, confirmation: 2 }),
			(error: unknown) =>
				(error as { statusCode?: number }).statusCode === 409 &&
				/holds 3 messages by now, and not the 2/.test((error as Error).message),
		);
		assert.equal((await current()).syncStatus, MailboxSyncStatus.synced);
		assert.equal(queue.length, 0);

		await requestDelete({ permanent: true, confirmation: 4 });
		assert.equal(queue.length, 1);
	});

	it("gives the event the time of the row, which a sync that is still running does not move", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { accountId, mailboxId } = receipts;
		await requestDelete();

		t.mock.timers.tick(1000);
		await store.mailbox.update(accountId, mailboxId, { messageCount: 3 });
		await store.mailbox.stampUnchanged(await current(), Date.now());

		assert.equal((await current()).messageCount, 3);
		assert.equal((await current()).updatedAt, queue[0].body.timestamp);
	});

	it("accepts a retry from a failed delete", async () => {
		await markAs(MailboxSyncStatus.failed);

		await requestDelete();

		assert.equal((await current()).syncStatus, MailboxSyncStatus.deleting);
		assert.equal(queue.length, 1);
	});

	it("answers a second delete with a 409 and enqueues nothing", async () => {
		await requestDelete();

		await assert.rejects(
			requestDelete(),
			(error: unknown) =>
				(error as { statusCode?: number }).statusCode === 409 &&
				(error as Error).message ===
					'A delete is already in progress for "Receipts".',
		);
		assert.equal(queue.length, 1);
	});

	it("answers a delete during a rename with a 409 naming the rename", async () => {
		await markAs(MailboxSyncStatus.pending, "Bonnen");

		await assert.rejects(
			requestDelete(),
			(error: unknown) =>
				(error as Error).message === 'A rename is in progress for "Receipts".',
		);
	});
});

describe("MailboxManagementService.failDelete", () => {
	it("marks the row failed and keeps its path, with no rename target", async () => {
		await requestDelete();

		await management().failDelete(
			account.accountId,
			receipts.mailboxId,
			{ timestamp: (await current()).updatedAt },
			"Permission denied",
		);

		const failed = await current();
		assert.equal(failed.syncStatus, MailboxSyncStatus.failed);
		assert.equal(failed.fullPath, "Receipts");
		assert.equal(failed.pendingPath, undefined);
	});
});
