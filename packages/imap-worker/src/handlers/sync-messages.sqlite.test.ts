import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { IImapConnection } from "@remit/mailbox-service";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { SyncMessagesEvent } from "../events.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const syncEvent = (w: World, mailboxId: string): SyncMessagesEvent => ({
	type: "SYNC_MESSAGES",
	accountId: w.account.accountId,
	mailboxId,
	eventId: `evt-${mailboxId}`,
	timestamp: Date.now(),
});

const sync = async (w: World, mailboxId: string): Promise<number> => {
	await syncMessages(syncEvent(w, mailboxId), w.ctx());
	return w.imap.connections;
};

describe("which SYNC_MESSAGES events reach the server", () => {
	it("a live mailbox does", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");

		assert.equal(await sync(w, inbox.mailboxId), 1);
	});

	// Issue #287: a NotFoundError at the head of the account's FIFO group
	// stalled every later event for the account.
	it("a mailbox whose row is gone is acked without connecting", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		await w.client.mailbox.delete(w.account.accountId, old.mailboxId);

		assert.equal(await sync(w, old.mailboxId), 0);
	});

	it("a mailbox being deleted is acked without connecting", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
		);

		assert.equal(await sync(w, old.mailboxId), 0);
	});

	it("a mailbox not yet created on the server is acked without connecting", async () => {
		const w = await store.world();
		const created = await w.client.mailboxQueue.createMailbox(
			{
				accountId: w.account.accountId,
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath: "Receipts",
				uidValidity: 0,
				uidNext: 0,
				highestModseq: "0",
				messageCount: 0,
				unseenCount: 0,
				deletedCount: 0,
				totalSize: 0,
				lastSyncUid: 0,
				highWaterMarkUid: 0,
				lastMessageSyncAt: 0,
				statusRefused: false,
			},
			w.account.accountId,
		);
		if (created.outcome !== "Created") throw new Error("path taken");

		assert.equal(await sync(w, created.mailbox.mailboxId), 0);
	});
});

// Issue #339: a delete asked for while the round is in flight lands inside
// the guard, and the round then fails deeper on a folder that is gone.
describe("a folder deleted while its sync is in flight", () => {
	it("resolves the event and records no error phase on the account", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const scope = () => {
			const inner = w.scope();
			const connection = w.imap.connection();
			const openBox = connection.openBox;
			let first = true;
			connection.openBox = async (path, readOnly) => {
				if (first) {
					first = false;
					await w.client.mailboxQueue.deleteMailbox(
						old.mailboxId,
						w.account.accountId,
					);
					w.imap.removeFolder("Old");
				}
				return openBox(path, readOnly);
			};
			return {
				getConnection: async () => connection,
				disconnect: inner.disconnect,
			};
		};

		await syncMessages(
			syncEvent(w, old.mailboxId),
			w.ctx({ pool: w.connectVia(scope) }),
		);

		const account = await w.client.account.get(w.account.accountId);
		assert.notEqual(account.syncPhase, "error");
	});
});

describe("a folder that another mail program deleted", () => {
	it("doesn't fail its sync", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		w.imap.removeFolder("Old");

		await sync(w, old.mailboxId);

		const account = await w.client.account.get(w.account.accountId);
		assert.notEqual(account.syncPhase, "error");
	});
});

// Dovecot closes the connection when the folder it has open is deleted.
describe("a connection that is lost while a folder syncs", () => {
	const syncWhileLosing = async (w: World, onLoss: () => void) => {
		const old = await w.folder("Old");
		let connections = 0;
		const pool = w.connectVia(() => {
			const connection = w.imap.connection();
			connections += 1;
			if (connections > 1) {
				return { ...w.scope(), getConnection: async () => connection };
			}
			let isConnected = true;
			const losing: IImapConnection = {
				...connection,
				get isConnected() {
					return isConnected;
				},
				getMailboxStatus: async () => {
					onLoss();
					isConnected = false;
					throw new Error("Connection not available");
				},
			};
			return { ...w.scope(), getConnection: async () => losing };
		});
		await syncMessages(syncEvent(w, old.mailboxId), w.ctx({ pool }));
	};

	it("doesn't fail the sync when the folder is gone", async () => {
		const w = await store.world();

		await syncWhileLosing(w, () => w.imap.removeFolder("Old"));

		const account = await w.client.account.get(w.account.accountId);
		assert.notEqual(account.syncPhase, "error");
	});

	it("fails the sync when the folder is still there", async () => {
		const w = await store.world();

		await assert.rejects(
			syncWhileLosing(w, () => {}),
			/Connection not available/,
		);
	});
});

describe("a round that moved nothing while more mail waits", () => {
	for (const condstore of [true, false]) {
		it(`queues no next round ${condstore ? "of changes" : "of a listing"}, and the next sync goes on`, async () => {
			const w = await store.world();
			w.imap.condstore = condstore;
			const inbox = await w.folder("INBOX");
			let unusable: number | undefined;
			const scope = () => {
				const connection = w.imap.connection();
				const { fetchMessages } = connection;
				connection.fetchMessages = async (uids) =>
					(await fetchMessages(uids)).filter((row) => row.uid !== unusable);
				return { ...w.scope(), getConnection: async () => connection };
			};
			const round = async () => {
				const from = w.queued().length;
				const ctx = w.ctx({ pool: w.connectVia(scope) });
				await syncMessages(syncEvent(w, inbox.mailboxId), {
					...ctx,
					config: { ...ctx.config, headerBatchSize: 1 },
				});
				const { initialSyncCompletedAt } = await w.client.mailbox.get(
					w.account.accountId,
					inbox.mailboxId,
				);
				return {
					next: w
						.queued()
						.slice(from)
						.filter(({ type }) => type === "SYNC_MESSAGES").length,
					initialSyncCompletedAt,
				};
			};
			const deliver = (id: string) =>
				w.imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
			deliver("a");
			await round();
			const { initialSyncCompletedAt } = await round();

			unusable = deliver("b");
			deliver("c");
			assert.deepEqual(await round(), { next: 0, initialSyncCompletedAt });

			unusable = undefined;
			assert.equal((await round()).next, 1);
		});
	}
});
