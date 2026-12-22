import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	arriveAt,
	openStore,
	seedAccount,
	seedMailbox,
	syncFolder,
} from "@remit/mailbox-service/test-helpers/test-store";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import { createRemitClient } from "../service/create-remit-client.js";
import { buildSharedDeps } from "../service/shared-deps.js";
import { MessageBulkOperations } from "./message.js";

const api = serveApi({ handlers: MessageBulkOperations, publicHandlers: {} });

/**
 * A message the browser still lists in the inbox, after another mail client
 * moved it to Trash and a sync recorded that.
 */
const staleInboxRow = async (t: TestContext) => {
	const store = await openStore();
	t.after(store.close);
	const queue = recordingQueue();
	const account = await seedAccount(store);
	const inbox = await seedMailbox(store, account, "INBOX");
	const trash = await seedMailbox(store, account, "Trash", {
		specialUse: "Trash",
	});
	const imap = new FakeImapServer();
	imap.addFolder("INBOX", { uidValidity: inbox.uidValidity });
	imap.addFolder("Trash", { uidValidity: trash.uidValidity });

	const raw = eml({ "Message-ID": "<stale-row@example.com>" });
	const messageId = await arriveAt(store, imap, account, inbox, raw);
	const { uid } = await store.message.get(messageId);
	imap.expunge("INBOX", uid);
	imap.deliver("Trash", raw);
	await syncFolder(store, account, trash, imap);
	const trashed = await store.message.get(messageId);
	assert.equal(trashed.mailboxId, trash.mailboxId);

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
	const postDelete = async (body: Record<string, unknown>) => {
		const response = await api.handleFetch(
			new Request("https://reader.test/messages/delete", {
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
	return { store, queue, messageId, trashed, postDelete };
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
});
