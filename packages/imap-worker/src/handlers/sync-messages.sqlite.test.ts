import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MailConnectionError } from "@remit/mailbox-service";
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
			{ permanent: true },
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
						{ permanent: true },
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

describe("a folder sync that fails without saying that the folder is gone", () => {
	// Dovecot closes the connection when the folder it has open is deleted.
	const failing = (w: World, during: () => void) =>
		w.connectVia(() => {
			const connection = w.imap.connection();
			const lost = async () => {
				throw new MailConnectionError("network", "Connection not available");
			};
			connection.getMailboxStatus = async () => {
				during();
				w.imap.drops += 1;
				connection.readMailboxStatus = lost;
				return lost();
			};
			return { ...w.scope(), getConnection: async () => connection };
		});

	it("is done when the server no longer lists the folder", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const pool = failing(w, () => w.imap.removeFolder("Old"));

		await syncMessages(syncEvent(w, old.mailboxId), w.ctx({ pool }));

		const account = await w.client.account.get(w.account.accountId);
		assert.notEqual(account.syncPhase, "error");
	});

	it("fails when the folder is still there, and says so", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		const pool = failing(w, () => {});

		await assert.rejects(
			syncMessages(syncEvent(w, old.mailboxId), w.ctx({ pool })),
			/Connection not available/,
		);

		const { syncPhase } = await w.client.account.get(w.account.accountId);
		assert.equal(syncPhase, "error");
	});

	it("reads the folder on a new connection when the first one drops", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		let hasDropped = false;
		const pool = w.connectVia(() => {
			const connection = w.imap.connection();
			const { openBox } = connection;
			connection.openBox = async (...args) => {
				if (hasDropped) return openBox(...args);
				hasDropped = true;
				w.imap.drops += 1;
				throw new MailConnectionError("network", "Connection not available");
			};
			return { ...w.scope(), getConnection: async () => connection };
		});

		await syncMessages(syncEvent(w, old.mailboxId), w.ctx({ pool }));

		assert.ok(hasDropped);
		const { syncPhase } = await w.client.account.get(w.account.accountId);
		assert.notEqual(syncPhase, "error");
	});

	it("doesn't connect again when it never had a connection", async () => {
		const w = await store.world();
		const old = await w.folder("Old");
		let connects = 0;
		const pool = w.connectVia(() => ({
			...w.scope(),
			getConnection: async () => {
				connects += 1;
				throw new Error("Failed to establish connection in required time");
			},
		}));

		await assert.rejects(
			syncMessages(syncEvent(w, old.mailboxId), w.ctx({ pool })),
			/required time/,
		);

		assert.equal(connects, 1);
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
