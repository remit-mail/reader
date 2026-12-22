import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
	failingQueue,
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { MailboxSyncService } from "@remit/mailbox-service";
import {
	eml,
	type FakeImapConnection,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	openStore,
	seedAccount,
	silentLog,
} from "@remit/mailbox-service/test-helpers/test-store";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import { createRemitClient } from "../service/create-remit-client.js";
import { buildSharedDeps } from "../service/shared-deps.js";
import { SyncOperations } from "./sync.js";

const api = serveApi<"sync">({ handlers: SyncOperations, publicHandlers: {} });

const setupSync = async (t: TestContext, queue: RecordingQueue) => {
	const store = await openStore();
	t.after(store.close);
	const { accountId, accountConfigId, email } = await seedAccount(store);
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
	const syncUrl = `https://reader.test/accounts/${accountId}/sync`;
	const request = (request: Request) =>
		api.handleFetch(
			request,
			{
				config: testApiConfig(),
				client: async () => client,
				identity: async () => ({
					kind: "user",
					accountConfigId,
					sub: "user-1",
					email,
				}),
				operator: async () => false,
				peopleDirectory: async () => null,
			},
			"sync-test",
		);
	return {
		accountId,
		store,
		postSync: () => request(new Request(syncUrl, { method: "POST" })),
		getStatus: () => request(new Request(`${syncUrl}/status`)),
	};
};

describe("POST /accounts/{accountId}/sync", () => {
	it("returns the queued event timestamp and reports it once discovery records it", async (t) => {
		const queue = recordingQueue();
		const { accountId, store, postSync, getStatus } = await setupSync(t, queue);

		const response = await postSync();

		assert.equal(response.status, 200);
		assert.equal(queue.sent.length, 1);
		assert.equal(queue.sent[0]?.body.type, "SYNC_MAILBOXES");
		assert.equal(queue.sent[0]?.body.accountId, accountId);
		assert.equal(queue.sent[0]?.body.explicitRequest, true);
		const { requestedAt } = await response.json();
		assert.ok(typeof requestedAt === "number");
		assert.equal(requestedAt, queue.sent[0].body.timestamp);

		const beforeDiscovery = await getStatus();
		assert.equal(beforeDiscovery.status, 200);
		assert.equal((await beforeDiscovery.json()).syncRequestedAt, undefined);

		await store.account.update(accountId, { syncRequestedAt: requestedAt });
		const status = await getStatus();
		assert.equal(status.status, 200);
		assert.equal((await status.json()).syncRequestedAt, requestedAt);
	});

	it("answers 500 when the enqueue fails", async (t) => {
		const queue = failingQueue(new Error("Queue unavailable"));

		const { postSync } = await setupSync(t, queue);
		const response = await postSync();

		assert.equal(response.status, 500);
		assert.equal(queue.sent.length, 1);
	});
});

describe("GET /accounts/{accountId}/sync/status", () => {
	const setupInbox = async (t: TestContext) => {
		const { accountId, store, getStatus } = await setupSync(
			t,
			recordingQueue(),
		);
		const imap = new FakeImapServer();
		imap.addFolder("INBOX");
		imap.deliver("INBOX", eml({}));
		imap.deliver("INBOX", eml({}));
		const sweep = (connection: FakeImapConnection = imap.connection()) =>
			new MailboxSyncService(
				store.mailbox,
				store.mailboxSpecialUse,
				silentLog,
			).syncMailboxes({ accountId }, connection);
		const inboxUnseen = async () => {
			const { mailboxes } = (await (await getStatus()).json()) as {
				mailboxes: { fullPath: string; unseenCount?: number }[];
			};
			return mailboxes.find(({ fullPath }) => fullPath === "INBOX")
				?.unseenCount;
		};
		return { store, imap, sweep, inboxUnseen };
	};

	it("reports a folder's new unread count after its mail was read on another device", async (t) => {
		const { imap, sweep, inboxUnseen } = await setupInbox(t);
		await sweep();
		assert.equal(await inboxUnseen(), 2);

		imap.store("INBOX", [1], ["\\Seen"]);
		await sweep();

		assert.equal(await inboxUnseen(), 1);
	});

	it("reports the unread count a failed attempt saved, also after the retry", async (t) => {
		const { store, imap, sweep, inboxUnseen } = await setupInbox(t);
		imap.addFolder("Broken");
		await sweep();
		imap.store("INBOX", [1], ["\\Seen"]);

		const update = store.mailbox.update.bind(store.mailbox);
		const inboxSaved = new Promise<void>((resolve) => {
			store.mailbox.update = async (...args) => {
				const saved = await update(...args);
				resolve();
				return saved;
			};
		});
		const connection = imap.connection();
		const status = connection.readMailboxStatus;
		connection.readMailboxStatus = async (path) => {
			if (path !== "Broken") return status(path);
			await inboxSaved;
			throw new Error("connection reset by peer");
		};
		await assert.rejects(sweep(connection), /connection reset by peer/);
		assert.equal(await inboxUnseen(), 1);

		await sweep();
		assert.equal(await inboxUnseen(), 1);
	});
});
