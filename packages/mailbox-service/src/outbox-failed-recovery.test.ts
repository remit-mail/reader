import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, OutboxMessageItem } from "@remit/data-ports";
import { ConflictError } from "@remit/data-ports/errors";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { OutboxAttachmentService } from "./outbox-attachment.js";
import { OutboxQueueService } from "./outbox-queue.js";
import { outboxReasonOf } from "./outbox-status.js";
import {
	beforeNext,
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
} from "./test-helpers/test-store.js";

let store: Store;
let account: AccountItem;
let capture: RecordingQueue;
let enqueued: RecordedMessage[];
let enqueueFails: Error | undefined;
let whileEnqueueing: () => Promise<unknown>;

beforeEach(async () => {
	store = await openStore();
	account = await seedAccount(store);
	enqueueFails = undefined;
	whileEnqueueing = async () => {};
	capture = recordingQueue();
	capture.answer(async () => {
		await whileEnqueueing();
		if (enqueueFails) throw enqueueFails;
		return {};
	});
	enqueued = capture.sent;
});

afterEach(async () => {
	await store.close();
});

const queue = () =>
	new OutboxQueueService({
		outboxMessageService: store.outboxMessage,
		outboxAttachmentService: new OutboxAttachmentService({
			outboxMessageService: store.outboxMessage,
			outboxAttachmentService: store.outboxAttachment,
			storage: store.storage(),
		}),
		outboxSchedulingPartService: store.outboxSchedulingPart,
		accountService: store.account,
		queue: capture,
	});

const message = (status: OutboxMessageItem["status"]) =>
	store.outboxMessage.create({
		accountId: account.accountId,
		accountConfigId: account.accountConfigId,
		fromAddress: "me@example.com",
		toAddresses: ["typo@exmaple.com"],
		messageIdValue: "<m1@example.com>",
		subject: "Invoice",
		textBody: "Attached.",
		status,
	});

const createInput = () => ({
	accountId: account.accountId,
	accountConfigId: account.accountConfigId,
	fromAddress: "me@example.com",
	toAddresses: ["them@example.com"],
	subject: "Invoice",
	textBody: "Attached.",
});

const current = (outboxMessageId: string) =>
	store.outboxMessage.get(account.accountConfigId, outboxMessageId);

const all = async () =>
	(await store.outboxMessage.listByAccount(account.accountId)).items;

const isConflict = (error: unknown) => {
	assert.ok(error instanceof ConflictError);
	assert.equal(error.statusCode, 409);
	return true;
};

describe("an enqueue that fails", () => {
	it("settles the new row of createAndSend at failed, saying why, and still reports the failure", async () => {
		enqueueFails = new Error("SQS unavailable");

		await assert.rejects(
			queue().createAndSend(createInput()),
			/SQS unavailable/,
		);

		const [row] = await all();
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.match(
			String(row.lastError),
			/could not be handed to the outgoing queue/,
		);
	});

	it("takes a sent draft to failed, never back to draft", async () => {
		const draft = await message(OutboxMessageStatus.draft);
		enqueueFails = new Error("SQS unavailable");

		await assert.rejects(
			queue().send(account.accountConfigId, draft.outboxMessageId),
		);

		assert.equal(
			(await current(draft.outboxMessageId)).status,
			OutboxMessageStatus.failed,
		);
	});

	it("returns a blocked row to blocked", async () => {
		const blocked = await message(OutboxMessageStatus.blocked);
		enqueueFails = new Error("SQS unavailable");

		await assert.rejects(
			queue().send(account.accountConfigId, blocked.outboxMessageId),
		);

		assert.equal(
			(await current(blocked.outboxMessageId)).status,
			OutboxMessageStatus.blocked,
		);
	});

	it("leaves a row the worker already took alone", async () => {
		const draft = await message(OutboxMessageStatus.draft);
		enqueueFails = new Error("SQS timed out after the event landed");
		whileEnqueueing = () =>
			store.outboxMessage.update(
				account.accountConfigId,
				draft.outboxMessageId,
				{ status: OutboxMessageStatus.sending },
			);

		await assert.rejects(
			queue().send(account.accountConfigId, draft.outboxMessageId),
		);

		assert.equal(
			(await current(draft.outboxMessageId)).status,
			OutboxMessageStatus.sending,
		);
	});

	it("leaves a row alone that the worker took and gave back for a retry", async () => {
		const draft = await message(OutboxMessageStatus.draft);
		enqueueFails = new Error("SQS timed out after the event landed");
		const write = (status: OutboxMessageItem["status"]) =>
			store.outboxMessage.update(
				account.accountConfigId,
				draft.outboxMessageId,
				{ status },
			);
		whileEnqueueing = async () => {
			await write(OutboxMessageStatus.sending);
			return write(OutboxMessageStatus.queued);
		};

		await assert.rejects(
			queue().send(account.accountConfigId, draft.outboxMessageId),
		);

		const row = await current(draft.outboxMessageId);
		assert.equal(row.status, OutboxMessageStatus.queued);
		assert.equal(row.lastError, undefined);
	});

	it("keeps the row queued when the enqueue succeeds", async () => {
		await queue().createAndSend(createInput());

		const [row] = await all();
		assert.equal(row.status, OutboxMessageStatus.queued);
		assert.equal(enqueued.length, 1);
	});
});

describe("a row the worker settled", () => {
	it("is sendable again from failed, and discardable", async () => {
		const failed = await message(OutboxMessageStatus.failed);

		await queue().send(account.accountConfigId, failed.outboxMessageId);
		assert.equal(
			(await current(failed.outboxMessageId)).status,
			OutboxMessageStatus.queued,
		);

		const other = await message(OutboxMessageStatus.failed);
		await queue().deleteDraft(account.accountConfigId, other.outboxMessageId);
		await assert.rejects(current(other.outboxMessageId));
	});

	it("is sendable again from unfiled, and discardable", async () => {
		const unfiled = await message(OutboxMessageStatus.unfiled);

		await queue().send(account.accountConfigId, unfiled.outboxMessageId);
		assert.equal(
			(await current(unfiled.outboxMessageId)).status,
			OutboxMessageStatus.queued,
		);

		const other = await message(OutboxMessageStatus.unfiled);
		await queue().deleteDraft(account.accountConfigId, other.outboxMessageId);
		await assert.rejects(current(other.outboxMessageId));
	});
});

describe("a send that may not repeat a delivery", () => {
	const mayHaveArrived = async () => {
		const row = await message(OutboxMessageStatus.unfiled);
		await store.outboxMessage.update(
			account.accountConfigId,
			row.outboxMessageId,
			{ lastError: "The connection dropped during the send." },
		);
		return row.outboxMessageId;
	};
	const sendOnce = (outboxMessageId: string) =>
		queue().send(account.accountConfigId, outboxMessageId, "Refuse");

	it("refuses an unfiled message with its reason, also after an edit and a failure, until the person sends it", async () => {
		const id = await mayHaveArrived();

		await assert.rejects(sendOnce(id), (error: Error) => {
			assert.match(
				error.message,
				/may already have arrived.+The connection dropped during the send\./,
			);
			return isConflict(error);
		});
		assert.equal((await current(id)).status, OutboxMessageStatus.unfiled);
		assert.equal(enqueued.length, 0);

		const { accountConfigId } = account;
		const edited = await queue().updateDraft(accountConfigId, id, {});
		assert.equal(edited.status, OutboxMessageStatus.draft);
		const warning = /An earlier attempt may have delivered this message/;
		await assert.rejects(sendOnce(id), warning);
		enqueueFails = new Error("SQS unavailable");
		await assert.rejects(queue().send(accountConfigId, id), /unavailable/);
		enqueueFails = undefined;
		const failed = await current(id);
		assert.equal(failed.status, OutboxMessageStatus.failed);
		assert.match(
			String(outboxReasonOf(failed)),
			/^An earlier attempt may have delivered.+The last attempt: .+could not be handed/,
		);
		await assert.rejects(sendOnce(id), warning);
		enqueued.length = 0;

		await queue().send(accountConfigId, id);
		assert.equal(enqueued.length, 1);
	});

	it("refuses one that turns unfiled while the send is being decided", async () => {
		const { outboxMessageId } = await message(OutboxMessageStatus.draft);
		beforeNext(store.outboxMessage, "updateIfUnchanged", () =>
			store.outboxMessage.update(account.accountConfigId, outboxMessageId, {
				status: OutboxMessageStatus.unfiled,
			}),
		);

		await assert.rejects(sendOnce(outboxMessageId), isConflict);
		assert.equal(
			(await current(outboxMessageId)).status,
			OutboxMessageStatus.unfiled,
		);
	});
});

describe("correcting a message that failed to send", () => {
	it("accepts the edit, keeps the content and returns the row to draft", async () => {
		const failed = await message(OutboxMessageStatus.failed);

		const updated = await queue().updateDraft(
			account.accountConfigId,
			failed.outboxMessageId,
			{ toAddresses: ["them@example.com"] },
		);

		assert.equal(updated.status, OutboxMessageStatus.draft);
		assert.deepEqual(updated.toAddresses, ["them@example.com"]);
		assert.equal(updated.subject, "Invoice");
	});

	it("sends the corrected message", async () => {
		const failed = await message(OutboxMessageStatus.failed);

		await queue().updateDraft(account.accountConfigId, failed.outboxMessageId, {
			toAddresses: ["them@example.com"],
		});
		await queue().send(account.accountConfigId, failed.outboxMessageId);

		assert.equal(
			(await current(failed.outboxMessageId)).status,
			OutboxMessageStatus.queued,
		);
		assert.equal(enqueued.length, 1);
	});

	it("accepts the edit on a blocked row too", async () => {
		const blocked = await message(OutboxMessageStatus.blocked);

		const updated = await queue().updateDraft(
			account.accountConfigId,
			blocked.outboxMessageId,
			{ subject: "Invoice, corrected" },
		);

		assert.equal(updated.status, OutboxMessageStatus.draft);
	});
});

describe("a message that moves while the request is deciding", () => {
	it("refuses the edit rather than pulling a queued row back to draft", async () => {
		const failed = await message(OutboxMessageStatus.failed);
		beforeNext(store.outboxMessage, "updateIfStatus", () =>
			store.outboxMessage.update(
				account.accountConfigId,
				failed.outboxMessageId,
				{ status: OutboxMessageStatus.queued },
			),
		);

		await assert.rejects(
			queue().updateDraft(account.accountConfigId, failed.outboxMessageId, {
				toAddresses: ["them@example.com"],
			}),
			isConflict,
		);

		assert.equal(
			(await current(failed.outboxMessageId)).status,
			OutboxMessageStatus.queued,
		);
	});

	it("refuses the send of a message that was edited in between", async () => {
		const draft = await message(OutboxMessageStatus.draft);
		whileEnqueueing = () =>
			queue().updateDraft(account.accountConfigId, draft.outboxMessageId, {
				subject: "Invoice, corrected",
			});

		await assert.rejects(
			queue().send(account.accountConfigId, draft.outboxMessageId),
			isConflict,
		);

		assert.equal(
			(await current(draft.outboxMessageId)).status,
			OutboxMessageStatus.draft,
		);
	});
});

describe("a message that is gone when its job is on the queue", () => {
	it("doesn't answer queued when it moved to another account", async () => {
		const draft = await message(OutboxMessageStatus.draft);
		const other = await seedAccount(store);
		whileEnqueueing = () =>
			queue().updateDraft(account.accountConfigId, draft.outboxMessageId, {
				sender: {
					accountId: other.accountId,
					fromAddress: "other@example.com",
				},
			});

		await assert.rejects(
			queue().send(account.accountConfigId, draft.outboxMessageId),
			(error: Error) => {
				assert.match(error.message, /no longer in the Outbox.+another account/);
				return isConflict(error);
			},
		);
	});
});

describe("a message that is not the user's to edit", () => {
	for (const status of [
		OutboxMessageStatus.queued,
		OutboxMessageStatus.sending,
		OutboxMessageStatus.sent,
	]) {
		it(`refuses the edit of a ${status} row`, async () => {
			const row = await message(status);

			await assert.rejects(
				queue().updateDraft(account.accountConfigId, row.outboxMessageId, {
					toAddresses: ["them@example.com"],
				}),
				isConflict,
			);

			assert.deepEqual((await current(row.outboxMessageId)).toAddresses, [
				"typo@exmaple.com",
			]);
		});
	}
});
