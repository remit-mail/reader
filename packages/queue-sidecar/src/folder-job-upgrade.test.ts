import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { upgradeFolderJobs } from "./folder-job-upgrade.js";
import { QueueStore } from "./store.js";

// The bodies, field for field, that v0.12.1 writes, and what the worker then
// receives. One account per job, because a FIFO group shows its first job only.
const jobs = [
	{
		name: "a move",
		stored:
			'{"type":"MESSAGE_MOVE","eventId":"event-1","timestamp":1762819200000,"accountId":"account-1","messageId":"message-1","sourceMailboxId":"mailbox-inbox","sourceMailboxPath":"INBOX","destinationMailboxId":"mailbox-archive","destinationMailboxPath":"Archive","uid":11}',
		received:
			'{"type":"MESSAGE_MOVE","eventId":"event-1","timestamp":1762819200000,"accountId":"account-1","messageId":"message-1","sourceMailboxId":"mailbox-inbox","sourceMailboxPath":"INBOX","destinationMailboxId":"mailbox-archive","destinationMailboxPath":"Archive","uid":11,"schemaVersion":3}',
	},
	{
		name: "a copy",
		stored:
			'{"type":"MESSAGE_COPY","eventId":"event-2","timestamp":1762819200000,"accountId":"account-2","sourceMessageId":"message-2","newMessageId":"message-3","sourceMailboxId":"mailbox-inbox","sourceMailboxPath":"INBOX","destinationMailboxId":"mailbox-archive","destinationMailboxPath":"Archive","uid":12}',
		received:
			'{"type":"MESSAGE_COPY","eventId":"event-2","timestamp":1762819200000,"accountId":"account-2","sourceMessageId":"message-2","newMessageId":"message-3","sourceMailboxId":"mailbox-inbox","sourceMailboxPath":"INBOX","destinationMailboxId":"mailbox-archive","destinationMailboxPath":"Archive","uid":12,"schemaVersion":3}',
	},
	{
		name: "a delete that moves to Trash",
		stored:
			'{"type":"MESSAGE_DELETE","schemaVersion":2,"eventId":"event-3","timestamp":1762819200000,"accountId":"account-3","messageId":"message-4","mailboxId":"mailbox-inbox","mailboxPath":"INBOX","uid":13,"operation":"move_to_trash","destinationMailboxId":"mailbox-trash","destinationMailboxPath":"Trash"}',
		received:
			'{"type":"MESSAGE_DELETE","schemaVersion":3,"eventId":"event-3","timestamp":1762819200000,"accountId":"account-3","messageId":"message-4","mailboxId":"mailbox-inbox","mailboxPath":"INBOX","uid":13,"operation":"move_to_trash","destinationMailboxId":"mailbox-trash","destinationMailboxPath":"Trash"}',
	},
	{
		name: "an Empty Trash",
		stored:
			'{"type":"EMPTY_TRASH","schemaVersion":2,"eventId":"event-4","timestamp":1762819200000,"accountId":"account-4","trashMailboxId":"mailbox-trash","trashMailboxPath":"Trash","trashUidValidity":1700000000}',
		received:
			'{"type":"EMPTY_TRASH","schemaVersion":3,"eventId":"event-4","timestamp":1762819200000,"accountId":"account-4","trashMailboxId":"mailbox-trash","trashMailboxPath":"Trash","trashUidValidity":1700000000}',
	},
	{
		name: "a permanent delete, which names no UIDVALIDITY",
		stored:
			'{"type":"MESSAGE_DELETE","schemaVersion":2,"eventId":"event-5","timestamp":1762819200000,"accountId":"account-5","messageId":"message-5","mailboxId":"mailbox-trash","mailboxPath":"Trash","uid":14,"operation":"permanent_delete"}',
		received:
			'{"type":"MESSAGE_DELETE","schemaVersion":2,"eventId":"event-5","timestamp":1762819200000,"accountId":"account-5","messageId":"message-5","mailboxId":"mailbox-trash","mailboxPath":"Trash","uid":14,"operation":"permanent_delete"}',
	},
	{
		name: "a mailbox sync, which is no folder job",
		stored:
			'{"type":"SYNC_MAILBOXES","eventId":"event-6","timestamp":1762819200000,"accountId":"account-6"}',
		received:
			'{"type":"SYNC_MAILBOXES","eventId":"event-6","timestamp":1762819200000,"accountId":"account-6"}',
	},
	...[
		"not JSON",
		"null",
		// SQLite reads this one up to the NUL and calls it valid. JSON.parse throws.
		'{"type":"MESSAGE_MOVE","accountId":"account-7","uid":15}\0',
	].map((body) => ({
		name: `the opaque body ${JSON.stringify(body)}`,
		stored: body,
		received: body,
	})),
];

it("marks the folder jobs v0.12.1 left in the live queue as version 3, and nothing else", () => {
	const store = new QueueStore(":memory:");
	const queues = ["remit-mailboxes.fifo", "remit-mailboxes-dlq.fifo"];
	for (const queueName of queues) {
		store.upsertQueue({
			name: queueName,
			fifo: true,
			visibilityTimeoutSeconds: 60,
		});
		for (const { name, stored } of jobs) {
			store.sendMessage({
				queueName,
				body: stored,
				groupId: name,
				deduplicationId: name,
			});
		}
	}

	upgradeFolderJobs(store);

	const [live, dead] = queues.map((queueName) =>
		store.receiveMessages({ queueName, maxMessages: 10 }),
	);
	assert.deepEqual(
		live.map(({ body, md5OfBody }) => ({ body, md5OfBody })),
		jobs.map(({ received }) => ({
			body: received,
			md5OfBody: createHash("md5").update(received).digest("hex"),
		})),
	);
	assert.deepEqual(
		dead.map(({ body }) => body),
		jobs.map(({ stored }) => stored),
	);
	store.close();
});
