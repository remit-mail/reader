import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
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
