import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { OutboxMessageItem } from "@remit/data-ports";
import { OutboxMessageStatus } from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import { OutboxAttachmentService } from "./outbox-attachment.js";
import { OutboxQueueService } from "./outbox-queue.js";
import {
	beforeNext,
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
} from "./test-helpers/test-store.js";

const SECOND = { accountId: "acc-second", fromAddress: "me@second.example" };

let store: Store;
let storage: StorageService;
let events: RecordingQueue;
let files: OutboxAttachmentService;
let queue: OutboxQueueService;
let draft: OutboxMessageItem;

beforeEach(async () => {
	store = await openStore();
	storage = store.storage();
	events = recordingQueue();
	files = new OutboxAttachmentService({
		outboxMessageService: store.outboxMessage,
		outboxAttachmentService: store.outboxAttachment,
		storage,
	});
	queue = new OutboxQueueService({
		outboxMessageService: store.outboxMessage,
		outboxAttachmentService: files,
		outboxSchedulingPartService: store.outboxSchedulingPart,
		accountService: store.account,
		queue: events,
	});
	const account = await seedAccount(store);
	draft = await queue.createDraft({
		accountId: account.accountId,
		accountConfigId: account.accountConfigId,
		fromAddress: "me@first.example",
		toAddresses: ["them@example.com"],
	});
});

afterEach(() => store.close());

const current = () =>
	store.outboxMessage.get(draft.accountConfigId, draft.outboxMessageId);

const sendFrom = (sender: { accountId: string; fromAddress: string }) =>
	queue.updateDraft(draft.accountConfigId, draft.outboxMessageId, { sender });

const send = () => queue.send(draft.accountConfigId, draft.outboxMessageId);

const reserve = async (): Promise<string> => {
	const minted = await files.mint({
		accountConfigId: draft.accountConfigId,
		outboxMessageId: draft.outboxMessageId,
		filename: "notes.txt",
		contentType: "text/plain",
		sizeBytes: 5,
	});
	if (minted.outcome !== "Minted") throw new Error("the file was refused");
	return minted.reservation.outboxAttachmentId;
};

const upload = async (outboxAttachmentId: string): Promise<void> => {
	await storage.storeOutboxAttachment({
		...draft,
		outboxAttachmentId,
		content: Buffer.from("notes"),
	});
};

const complete = (outboxAttachmentId: string) =>
	files.complete({ ...draft, outboxAttachmentId });

const contentsUnder = async (accountId: string): Promise<string[]> =>
	(
		await files.contentsFor(
			draft.accountConfigId,
			accountId,
			draft.outboxMessageId,
		)
	).map((file) => file.content.toString());

describe("changing the account a draft is sent from", () => {
	it("moves the Message-ID to the domain of the new account", async () => {
		const updated = await sendFrom(SECOND);

		assert.deepEqual(
			[updated.accountId, updated.fromAddress],
			[SECOND.accountId, SECOND.fromAddress],
		);
		assert.equal(
			updated.messageIdValue,
			draft.messageIdValue.replace("first.example", "second.example"),
		);
	});

	it("stops a send that was decided on the old account", async () => {
		beforeNext(store.outboxMessage, "updateIfStatus", () =>
			store.outboxMessage.update(
				draft.accountConfigId,
				draft.outboxMessageId,
				SECOND,
			),
		);

		await assert.rejects(send(), { statusCode: 409 });

		assert.equal((await current()).status, OutboxMessageStatus.draft);
		assert.deepEqual(events.sent, []);
	});

	it("leaves a send that came first its account and its files", async () => {
		const file = await reserve();
		await upload(file);
		await complete(file);
		beforeNext(store.outboxMessage, "updateIfStatus", send);

		await assert.rejects(sendFrom(SECOND), { statusCode: 409 });

		const { status, accountId } = await current();
		assert.deepEqual(
			{ status, accountId },
			{ status: OutboxMessageStatus.queued, accountId: draft.accountId },
		);
		assert.equal(events.sent[0]?.body.accountId, draft.accountId);
		assert.deepEqual(await contentsUnder(draft.accountId), ["notes"]);
	});

	it("takes along a file that finishes uploading after the change", async () => {
		const file = await reserve();
		await sendFrom(SECOND);
		await upload(file);

		const completed = await complete(file);

		assert.equal(completed.outcome, "Completed");
		assert.deepEqual(await contentsUnder(SECOND.accountId), ["notes"]);
	});

	it("brings the file along when a later send finds it under the other account", async () => {
		const file = await reserve();
		await upload(file);
		await complete(file);
		await store.outboxAttachment.moveToAccount(draft.accountConfigId, file, {
			accountId: SECOND.accountId,
			storageKey: (
				await storage.storeOutboxAttachment({
					...draft,
					accountId: SECOND.accountId,
					outboxAttachmentId: file,
					content: Buffer.from("notes"),
				})
			).storageKey,
		});
		await storage.deleteOutboxAttachments(
			draft.accountConfigId,
			draft.accountId,
			draft.outboxMessageId,
		);

		await send();

		assert.deepEqual(await contentsUnder(draft.accountId), ["notes"]);
	});

	it("changes nothing when a file can't be read", async () => {
		const file = await reserve();
		await upload(file);
		await complete(file);
		await storage.deleteOutboxAttachments(
			draft.accountConfigId,
			draft.accountId,
			draft.outboxMessageId,
		);

		await assert.rejects(sendFrom(SECOND), {
			statusCode: 409,
			message: /"notes.txt" is no longer stored/,
		});

		assert.equal((await current()).accountId, draft.accountId);
	});

	it("goes through when the edit removes the file that can't be read", async () => {
		const file = await reserve();
		await upload(file);
		await complete(file);
		await storage.deleteOutboxAttachments(
			draft.accountConfigId,
			draft.accountId,
			draft.outboxMessageId,
		);

		const updated = await queue.updateDraft(
			draft.accountConfigId,
			draft.outboxMessageId,
			{ sender: SECOND, attachmentIds: [] },
		);

		assert.equal(updated.accountId, SECOND.accountId);
	});
});
