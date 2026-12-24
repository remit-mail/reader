/**
 * A message with nobody to send to must be refused where the person who pressed
 * Send can see the refusal.
 *
 * `@minItems(1)` on `CreateOutboxMessageInput.toAddresses` was the only check
 * anywhere on the path, and neither route into the queue passes it: `send`
 * takes a stored draft, which the update endpoint will happily strip every
 * address off, and `createAndSend` reaches nodemailer with whatever it was
 * handed. Nodemailer refuses an empty envelope inside the SMTP worker, so the
 * message dies in the DLQ and the composer reports a send that went nowhere.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import type {
	AccountItem,
	IAccountRepository,
	IOutboxMessageRepository,
	OutboxAttachmentItem,
	OutboxMessageItem,
} from "@remit/data-ports";
import {
	answerOf,
	BadRequestError,
	ForwardOriginalMissingError,
	MailSyncOffError,
} from "@remit/data-ports/errors";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { OutboxMessageStatus } from "@remit/domain-enums";
import { OutboxAttachmentService } from "./outbox-attachment.js";
import { OutboxQueueService } from "./outbox-queue.js";
import {
	openStore,
	type Store,
	seedAccount,
} from "./test-helpers/test-store.js";

const ACCOUNT_CONFIG_ID = "cfg-1";
const ACCOUNT_ID = "acc-1";
const OUTBOX_MESSAGE_ID = "ob-1";

const draft = (overrides: Partial<OutboxMessageItem>): OutboxMessageItem =>
	({
		outboxMessageId: OUTBOX_MESSAGE_ID,
		accountId: ACCOUNT_ID,
		accountConfigId: ACCOUNT_CONFIG_ID,
		fromAddress: "me@example.com",
		toAddresses: ["them@example.com"],
		ccAddresses: [],
		bccAddresses: [],
		references: [],
		messageIdValue: "<m1@example.com>",
		status: OutboxMessageStatus.draft,
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	}) as OutboxMessageItem;

interface Harness {
	service: OutboxQueueService;
	queue: RecordingQueue;
	created: number;
	statusWrites: string[];
}

const createHarness = (
	stored: OutboxMessageItem,
	attachments: OutboxAttachmentItem[] = [],
	syncedServices: string[] = ["Mail"],
): Harness => {
	const harness: Harness = {
		service: undefined as unknown as OutboxQueueService,
		queue: recordingQueue(),
		created: 0,
		statusWrites: [],
	};

	const outboxMessageService = {
		get: async () => stored,
		create: async (input: Record<string, unknown>) => {
			harness.created += 1;
			return draft(input as Partial<OutboxMessageItem>);
		},
		updateIfUnchanged: async (
			_configId: string,
			_read: OutboxMessageItem,
			input: { status?: OutboxMessageItem["status"] },
		) => {
			if (input.status) harness.statusWrites.push(input.status);
			return draft(input as Partial<OutboxMessageItem>);
		},
	} as unknown as IOutboxMessageRepository;

	harness.service = new OutboxQueueService({
		outboxMessageService,
		outboxAttachmentService: {
			unfinishedUpload: async () =>
				attachments.find((item) => item.state !== "Stored"),
		} as unknown as OutboxAttachmentService,
		outboxSchedulingPartService: { find: async () => null },
		accountService: {
			get: async () => ({ syncedServices }),
		} as unknown as IAccountRepository,
		queue: harness.queue,
	});

	return harness;
};

const sendInput = (overrides: Record<string, unknown>) => ({
	accountId: ACCOUNT_ID,
	accountConfigId: ACCOUNT_CONFIG_ID,
	fromAddress: "me@example.com",
	toAddresses: [] as string[],
	...overrides,
});

describe("OutboxQueueService and a message with nowhere to go", () => {
	it("refuses to queue a stored draft that has lost every address", async () => {
		const harness = createHarness(
			draft({ toAddresses: [], ccAddresses: [], bccAddresses: [] }),
		);

		await assert.rejects(
			() => harness.service.send(ACCOUNT_CONFIG_ID, OUTBOX_MESSAGE_ID),
			(error: unknown) => {
				assert.ok(error instanceof BadRequestError);
				assert.equal(error.statusCode, 400);
				return true;
			},
		);

		assert.deepEqual(harness.statusWrites, [], "it stayed a draft");
		assert.deepEqual(harness.queue.sent, [], "nothing reached the SMTP queue");
	});

	it("refuses to queue a draft with a file still uploading, and names the file", async () => {
		const harness = createHarness(draft({}), [
			{
				outboxAttachmentId: "att-1",
				outboxMessageId: OUTBOX_MESSAGE_ID,
				accountId: ACCOUNT_ID,
				accountConfigId: ACCOUNT_CONFIG_ID,
				filename: "report.pdf",
				contentType: "application/pdf",
				sizeBytes: 10,
				state: "Pending",
				storageKey: "k",
				reservationExpiresAt: Number.MAX_SAFE_INTEGER,
				createdAt: 0,
				updatedAt: 0,
			},
		]);

		await assert.rejects(
			() => harness.service.send(ACCOUNT_CONFIG_ID, OUTBOX_MESSAGE_ID),
			(error: unknown) => {
				assert.ok(error instanceof BadRequestError);
				assert.match(error.message, /^Attachment att-1 has not finished/);
				assert.doesNotMatch(inspect(error), /report\.pdf/);
				assert.match(
					answerOf(error),
					/"report\.pdf" has not finished uploading/,
				);
				return true;
			},
		);

		assert.deepEqual(harness.statusWrites, [], "it stayed a draft");
		assert.deepEqual(harness.queue.sent, [], "nothing reached the SMTP queue");
	});

	it("queues a draft addressed only in Bcc — that envelope is real", async () => {
		const harness = createHarness(
			draft({ toAddresses: [], bccAddresses: ["them@example.com"] }),
		);

		await harness.service.send(ACCOUNT_CONFIG_ID, OUTBOX_MESSAGE_ID);

		assert.deepEqual(harness.statusWrites, [OutboxMessageStatus.queued]);
		assert.equal(harness.queue.sent.length, 1);
	});

	it("refuses a send-immediately create with no addresses, before writing a row", async () => {
		const harness = createHarness(draft({}));

		await assert.rejects(
			() => harness.service.createAndSend(sendInput({})),
			(error: unknown) => {
				assert.ok(error instanceof BadRequestError);
				assert.equal(error.statusCode, 400);
				return true;
			},
		);

		assert.equal(harness.created, 0, "no queued row was left behind");
		assert.deepEqual(harness.queue.sent, [], "nothing reached the SMTP queue");
	});

	it("still creates and queues a send-immediately message that has a recipient", async () => {
		const harness = createHarness(draft({}));

		await harness.service.createAndSend(
			sendInput({ toAddresses: ["them@example.com"] }),
		);

		assert.equal(harness.created, 1);
		assert.equal(harness.queue.sent.length, 1);
	});
});

describe("OutboxQueueService and an account with mail off", () => {
	const refusesWithTheFix = (error: unknown): boolean => {
		assert.ok(error instanceof MailSyncOffError);
		assert.equal(error.statusCode, 400);
		assert.equal(error.publicApiError?.code, "mail_sync_off");
		assert.match(error.message, /Turn Mail back on .* in Settings/);
		return true;
	};

	it("refuses to queue a stored draft and leaves it a draft", async () => {
		const harness = createHarness(draft({}), [], ["Calendar"]);

		await assert.rejects(
			() => harness.service.send(ACCOUNT_CONFIG_ID, OUTBOX_MESSAGE_ID),
			refusesWithTheFix,
		);

		assert.deepEqual(harness.statusWrites, []);
		assert.deepEqual(harness.queue.sent, []);
	});

	it("refuses a send-immediately create before writing a row", async () => {
		const harness = createHarness(draft({}), [], ["Calendar"]);

		await assert.rejects(
			() =>
				harness.service.createAndSend(
					sendInput({ toAddresses: ["them@example.com"] }),
				),
			refusesWithTheFix,
		);

		assert.equal(harness.created, 0);
		assert.deepEqual(harness.queue.sent, []);
	});

	it("sends from an account syncing mail and calendar", async () => {
		const harness = createHarness(draft({}), [], ["Mail", "Calendar"]);

		await harness.service.send(ACCOUNT_CONFIG_ID, OUTBOX_MESSAGE_ID);

		assert.equal(harness.queue.sent.length, 1);
	});
});

describe("OutboxQueueService and a forward without its original", () => {
	const missingOriginalId = "msg-original";
	let store: Store;
	let account: AccountItem;
	let queue: RecordingQueue;
	let service: OutboxQueueService;

	beforeEach(async () => {
		store = await openStore();
		account = await seedAccount(store);
		queue = recordingQueue();
		service = new OutboxQueueService({
			outboxMessageService: store.outboxMessage,
			outboxAttachmentService: new OutboxAttachmentService({
				outboxMessageService: store.outboxMessage,
				outboxAttachmentService: store.outboxAttachment,
				storage: store.storage(),
			}),
			outboxSchedulingPartService: store.outboxSchedulingPart,
			accountService: store.account,
			queue,
		});
	});

	afterEach(() => store.close());

	const forward = () => ({
		accountId: account.accountId,
		accountConfigId: account.accountConfigId,
		fromAddress: "me@example.com",
		toAddresses: ["them@example.com"],
		missingOriginalId,
	});
	const savedForward = async () =>
		(await service.createDraft(forward())).outboxMessageId;
	const send = (id: string, withoutOriginal?: boolean) =>
		service.send(account.accountConfigId, id, "Send", withoutOriginal);
	const assertStored = async (
		id: string,
		status: OutboxMessageItem["status"],
	) => {
		const row = await store.outboxMessage.get(account.accountConfigId, id);
		assert.equal(row.status, status);
		assert.equal(row.missingOriginalId, missingOriginalId);
	};
	const failedForward = async () => {
		const id = await savedForward();
		queue.answer(async () => {
			throw new Error("SQS unavailable");
		});
		await assert.rejects(send(id, true), /SQS unavailable/);
		await assertStored(id, OutboxMessageStatus.failed);
		queue.answer(async () => ({}));
		queue.sent.length = 0;
		return id;
	};

	const refusesWithTheOriginal = (error: unknown): boolean => {
		assert.ok(error instanceof ForwardOriginalMissingError);
		assert.equal(error.statusCode, 400);
		assert.deepEqual(error.publicApiError, {
			code: "forward_original_missing",
			details: { messageId: missingOriginalId },
		});
		return true;
	};

	it("refuses to queue the draft and leaves it a draft", async () => {
		const id = await savedForward();

		await assert.rejects(send(id), refusesWithTheOriginal);

		await assertStored(id, OutboxMessageStatus.draft);
		assert.deepEqual(queue.sent, []);
	});

	it("queues it when the send says so, and keeps the field", async () => {
		const id = await savedForward();

		await send(id, true);

		await assertStored(id, OutboxMessageStatus.queued);
		assert.equal(queue.sent.length, 1);
	});

	it("queues a failed one again without asking", async () => {
		const id = await failedForward();

		await send(id);

		await assertStored(id, OutboxMessageStatus.queued);
		assert.equal(queue.sent.length, 1);
	});

	it("asks again once a failed one is edited", async () => {
		const id = await failedForward();
		await service.updateDraft(account.accountConfigId, id, {
			textBody: "FYI",
		});

		await assert.rejects(send(id), refusesWithTheOriginal);

		await assertStored(id, OutboxMessageStatus.draft);
		assert.deepEqual(queue.sent, []);
	});

	it("still refuses it after a change of account", async () => {
		const { outboxMessageId: id } = await service.updateDraft(
			account.accountConfigId,
			await savedForward(),
			{ sender: { accountId: "acc-other", fromAddress: "other@example.com" } },
		);

		await assert.rejects(send(id), refusesWithTheOriginal);

		await assertStored(id, OutboxMessageStatus.draft);
		assert.deepEqual(queue.sent, []);
	});

	it("refuses a send-immediately create and leaves no row", async () => {
		await assert.rejects(
			service.createAndSend(forward()),
			refusesWithTheOriginal,
		);

		const { items } = await store.outboxMessage.listByAccount(
			account.accountId,
		);
		assert.deepEqual(items, []);
		assert.deepEqual(queue.sent, []);
	});
});

describe("OutboxQueueService and mail that waits for a password", () => {
	it("orders each waiting message once and leaves the rest", async (t) => {
		const store = await openStore();
		t.after(() => store.close());
		const { accountId, accountConfigId } = await seedAccount(store);
		const queue = recordingQueue();
		const service = new OutboxQueueService({
			outboxMessageService: store.outboxMessage,
			outboxAttachmentService: new OutboxAttachmentService({
				outboxMessageService: store.outboxMessage,
				outboxAttachmentService: store.outboxAttachment,
				storage: store.storage(),
			}),
			outboxSchedulingPartService: store.outboxSchedulingPart,
			accountService: store.account,
			queue,
		});
		const stored = async (
			patch: Pick<OutboxMessageItem, "status" | "lastError">,
		) => {
			const { outboxMessageId } = await service.createDraft({
				accountId,
				accountConfigId,
				fromAddress: "me@example.com",
				toAddresses: ["them@example.com"],
			});
			await store.outboxMessage.update(accountConfigId, outboxMessageId, patch);
			return outboxMessageId;
		};
		const waiting = await stored({
			status: OutboxMessageStatus.blocked,
			// Written out, because stored messages carry this text.
			lastError:
				"This account needs its password before it can send. Open Settings → Accounts and enter it. This message then goes out by itself.",
		});
		const left = [
			await stored({
				status: OutboxMessageStatus.blocked,
				lastError: "Sending is off for this account",
			}),
			await stored({ status: OutboxMessageStatus.draft }),
			await stored({ status: OutboxMessageStatus.sent }),
		];

		await service.sendWaitingForPassword(accountId);
		await service.sendWaitingForPassword(accountId);

		assert.deepEqual(
			queue.sent.map(({ body }) => body.outboxMessageId),
			[waiting],
		);
		const { items } = await store.outboxMessage.listByAccount(accountId);
		const statusOf = new Map(
			items.map((item) => [item.outboxMessageId, item.status]),
		);
		assert.equal(statusOf.get(waiting), OutboxMessageStatus.queued);
		assert.deepEqual(
			left.map((id) => statusOf.get(id)),
			[
				OutboxMessageStatus.blocked,
				OutboxMessageStatus.draft,
				OutboxMessageStatus.sent,
			],
		);
	});
});

describe("OutboxQueueService and a reply's threading headers", () => {
	it("stores the parent's ids bare however they were bracketed", async () => {
		const { service } = createHarness(draft({}));

		const outbox = await service.createDraft(
			sendInput({
				toAddresses: ["them@example.com"],
				inReplyTo: "<parent@example.com>",
				references: [
					"<<root@example.com>>",
					"parent@example.com",
					"<parent@example.com>",
				],
			}),
		);

		assert.equal(outbox.inReplyTo, "parent@example.com");
		assert.deepEqual(outbox.references, [
			"root@example.com",
			"parent@example.com",
		]);
	});
});
