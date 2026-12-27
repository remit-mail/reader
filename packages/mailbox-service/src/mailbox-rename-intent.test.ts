import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { fifoMailboxManagement, MailboxQueueService } from "./mailbox-queue.js";
import {
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
} from "./test-helpers/test-store.js";

let store: Store;
let capture: RecordingQueue;
let account: AccountItem;

beforeEach(async () => {
	capture = recordingQueue();
	store = await openStore();
	account = await seedAccount(store);
});

afterEach(async () => {
	await store.close();
});

const folder = async (
	fullPath: string,
	state?: { syncStatus: MailboxItem["syncStatus"]; pendingPath?: string },
): Promise<MailboxItem> => {
	const mailbox = await seedMailbox(store, account, fullPath);
	if (!state) return mailbox;
	const moved = await store.mailbox.transition(
		account.accountId,
		mailbox.mailboxId,
		{
			from: [MailboxSyncStatus.synced],
			to: state.syncStatus,
			set: state.pendingPath ? { pendingPath: state.pendingPath } : {},
		},
	);
	if (!moved) throw new Error(`could not put ${fullPath} in its state`);
	return moved;
};

const queueService = () =>
	new MailboxQueueService({
		mailboxService: store.mailbox,
		messageService: store.message,
		enqueue: fifoMailboxManagement(capture.fifo),
	});

const rename = (mailbox: MailboxItem, newPath: string) =>
	queueService().renameMailbox(mailbox.mailboxId, newPath, account.accountId);

const dismiss = (mailbox: MailboxItem) =>
	queueService().dismissMailboxIntent(mailbox.mailboxId, account.accountId);

const current = (mailbox: MailboxItem) =>
	store.mailbox.get(account.accountId, mailbox.mailboxId);

const rejectsWith409 = (message: string) => (error: unknown) =>
	(error as { statusCode?: number }).statusCode === 409 &&
	(error as Error).message === message;

describe("MailboxQueueService.renameMailbox records the intent", () => {
	it("records a retry from a failed rename onto the same row", async () => {
		const parent = await folder("Work", {
			syncStatus: MailboxSyncStatus.failed,
			pendingPath: "Projects",
		});

		await rename(parent, "Projects");

		const retried = await current(parent);
		assert.equal(retried.syncStatus, MailboxSyncStatus.pending);
		assert.equal(retried.pendingPath, "Projects");
	});

	it("refuses with a 409 naming the folder's own delete", async () => {
		const parent = await folder("Archive", {
			syncStatus: MailboxSyncStatus.deleting,
		});

		await assert.rejects(
			rename(parent, "Archief"),
			rejectsWith409('A delete is already in progress for "Archive".'),
		);
	});
});

describe("MailboxQueueService.dismissMailboxIntent", () => {
	it("dismisses a failed delete on the named folder alone", async () => {
		const parent = await folder("Work", {
			syncStatus: MailboxSyncStatus.failed,
		});
		const child = await folder("Work/2026", {
			syncStatus: MailboxSyncStatus.failed,
		});

		await dismiss(parent);

		assert.equal((await current(parent)).syncStatus, MailboxSyncStatus.synced);
		assert.equal((await current(child)).syncStatus, MailboxSyncStatus.failed);
	});

	it("leaves a folder with nothing to dismiss as it is", async () => {
		const work = await folder("Work");

		assert.equal((await dismiss(work)).syncStatus, MailboxSyncStatus.synced);
	});

	it("refuses with a 409 while a mutation is still in flight", async () => {
		const work = await folder("Work", {
			syncStatus: MailboxSyncStatus.pending,
			pendingPath: "Projects",
		});

		await assert.rejects(
			dismiss(work),
			rejectsWith409('A rename is in progress for "Work".'),
		);
	});
});
