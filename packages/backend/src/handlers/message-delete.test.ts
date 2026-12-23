import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	openStore,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import { createRemitClient } from "../service/create-remit-client.js";
import { buildSharedDeps } from "../service/shared-deps.js";
import { MessageBulkOperations } from "./message.js";

const api = serveApi({ handlers: MessageBulkOperations, publicHandlers: {} });

/**
 * A message the browser still lists in the inbox, after another mail client
 * moved it to Trash and a sync recorded that. The request carries ids alone, so
 * the stored placement is all the server has to go on.
 */
const staleInboxRow = async (t: TestContext) => {
	const store = await openStore();
	t.after(store.close);
	const queue = recordingQueue();
	const account = await seedAccount(store);
	const trash = await seedMailbox(store, account, "Trash", {
		specialUse: "Trash",
	});
	const { message: trashed } = await seedMessage(store, account, trash, 5);
	const { messageId } = trashed;

	const client = createRemitClient({
		...buildSharedDeps(
			{
				sync: queue.fifo,
				accountFanout: queue,
				smtp: queue,
				messageManagement: queue,
				body: queue,
			},
			{
				get: async () => ({ value: { state: "None" }, source: "Config" }),
				put: async () => {},
				delete: async () => {},
			},
			[{ name: "Inline", thresholds: { state: "Unset" } }],
		),
		repositories: store,
		storage: store.storage(),
	});
	const post = async (path: string, body: Record<string, unknown>) => {
		const response = await api.handleFetch(
			new Request(`https://reader.test/messages/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			{
				config: testApiConfig(),
				client: async () => client,
				identity: async () => ({
					kind: "user",
					accountConfigId: account.accountConfigId,
					sub: "user-1",
					email: account.email,
				}),
				operator: async () => false,
				peopleDirectory: async () => null,
			},
			"delete-test",
		);
		assert.equal(response.status, 200);
		return response.json();
	};
	const postDelete = (body: Record<string, unknown>) => post("delete", body);
	const postMove = (body: Record<string, unknown>) => post("move", body);
	const { mailboxId: inboxId } = await seedMailbox(store, account, "INBOX");
	const { mailboxId: archiveId } = await seedMailbox(store, account, "Archive");
	return {
		store,
		queue,
		messageId,
		trashed,
		inboxId,
		archiveId,
		postDelete,
		postMove,
	};
};

describe("POST /messages/delete on a message another client moved to Trash", () => {
	it("leaves it in Trash and counts it as not deleted", async (t) => {
		const { store, queue, messageId, trashed, postDelete } =
			await staleInboxRow(t);

		assert.deepEqual(await postDelete({ messageIds: [messageId] }), {
			successCount: 0,
			failureCount: 1,
		});

		assert.deepEqual(queue.sent, []);
		assert.deepEqual(await store.message.get(messageId), trashed);
	});

	it("erases it when the request says permanent", async (t) => {
		const { queue, messageId, trashed, postDelete } = await staleInboxRow(t);

		assert.deepEqual(
			await postDelete({ messageIds: [messageId], permanent: true }),
			{ successCount: 1, failureCount: 0 },
		);

		assert.deepEqual(
			queue.sent.map(({ body }) => [body.operation, body.mailboxId, body.uid]),
			[["permanent_delete", trashed.mailboxId, trashed.uid]],
		);
	});

	it("erases it only from the folder the request expects it in", async (t) => {
		const { store, queue, messageId, trashed, inboxId, postDelete } =
			await staleInboxRow(t);
		const erase = { messageIds: [messageId], permanent: true };

		assert.deepEqual(
			await postDelete({ ...erase, expectedMailboxId: inboxId }),
			{ successCount: 0, failureCount: 1 },
		);
		assert.deepEqual(queue.sent, []);
		assert.deepEqual(await store.message.get(messageId), trashed);

		assert.deepEqual(
			await postDelete({ ...erase, expectedMailboxId: trashed.mailboxId }),
			{ successCount: 1, failureCount: 0 },
		);
		assert.equal(queue.sent.length, 1);
	});
});

describe("POST /messages/move on a message another client moved to Trash", () => {
	it("takes it out of Trash only when the request expects it there", async (t) => {
		const { store, queue, messageId, trashed, inboxId, archiveId, postMove } =
			await staleInboxRow(t);
		const undo = { messageIds: [messageId], destinationMailboxId: inboxId };

		assert.deepEqual(
			await postMove({ ...undo, expectedMailboxId: archiveId }),
			{ successCount: 0, failureCount: 1 },
		);
		assert.deepEqual(queue.sent, []);
		assert.deepEqual(await store.message.get(messageId), trashed);

		assert.deepEqual(
			await postMove({ ...undo, expectedMailboxId: trashed.mailboxId }),
			{ successCount: 1, failureCount: 0 },
		);
		assert.equal((await store.message.get(messageId)).mailboxId, inboxId);
	});
});
