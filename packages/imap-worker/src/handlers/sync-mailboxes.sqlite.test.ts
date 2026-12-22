import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import {
	AccountAuthType,
	ConnectionState,
	SyncPhase,
} from "@remit/domain-enums";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { MailConnectionError } from "@remit/mailbox-service/types";
import { emitFrom } from "../emit.js";
import type { SyncMailboxesEvent } from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { drainPendingFlagPushes, syncMailboxes } from "./sync-mailboxes.js";
import { syncMessages } from "./sync-messages.js";

const discoveryEvent = (accountId: string): SyncMailboxesEvent => ({
	type: "SYNC_MAILBOXES",
	eventId: "mailbox-discovery",
	timestamp: 1_700_000_000_000,
	accountId,
	explicitRequest: true,
});

describe("mailbox discovery round identity", () => {
	it("stamps complete when mail sync is off", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			syncedServices: [],
			syncRequestedAt: event.timestamp - 1,
			syncPhase: SyncPhase.discovering_mailboxes,
		});

		await syncMailboxes(event, world.ctx());

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.complete);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps complete when the host cannot sync", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			imapHost: "imap.invalid",
			syncRequestedAt: event.timestamp - 1,
			syncPhase: SyncPhase.discovering_mailboxes,
		});

		await syncMailboxes(event, world.ctx());

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.complete);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps error when the account already requires reauth", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			connectionState: ConnectionState.ReauthRequired,
			syncRequestedAt: event.timestamp - 1,
			syncPhase: SyncPhase.discovering_mailboxes,
		});

		await syncMailboxes(event, world.ctx());

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps error when the account has no credential", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			authType: AccountAuthType.OauthMicrosoft,
			lastError: "An earlier sync failed",
		});

		await syncMailboxes(event, world.ctx());

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(stored.connectionState, ConnectionState.ReauthRequired);
		assert.equal(stored.lastError, undefined);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps error when OAuth refresh requires reauth", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			authType: AccountAuthType.OauthMicrosoft,
			oauthRefreshTokenHash: await encryptRefreshToken(
				"refresh-token",
				world.client.secrets,
			),
			lastError: "An earlier sync failed",
		});

		await syncMailboxes(
			event,
			world.ctx({
				oauth: {
					getAccessToken: async () => {
						throw new RefreshTokenError({
							kind: "reauth-required",
							code: "invalid_grant",
						});
					},
				},
			}),
		);

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(stored.connectionState, ConnectionState.ReauthRequired);
		assert.equal(stored.lastError, undefined);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps error when IMAP rejects OAuth authentication", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {
			authType: AccountAuthType.OauthMicrosoft,
			oauthRefreshTokenHash: await encryptRefreshToken(
				"refresh-token",
				world.client.secrets,
			),
			lastError: "An earlier sync failed",
		});
		const pool = world.connectVia(() => ({
			getConnection: async () => {
				throw new MailConnectionError("auth", "IMAP authentication rejected");
			},
			disconnect: async () => {},
		}));

		await syncMailboxes(
			event,
			world.ctx({
				pool,
				oauth: {
					getAccessToken: async () => ({
						accessToken: "access-token",
						expiresAt: 0,
						grantedScopes: [],
					}),
				},
			}),
		);

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(stored.connectionState, ConnectionState.ReauthRequired);
		assert.equal(stored.lastError, "IMAP authentication rejected");
	});

	it("stamps and rethrows a password authentication failure", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		const error = new MailConnectionError("auth", "Password rejected");
		const pool = world.connectVia(() => ({
			getConnection: async () => {
				throw error;
			},
			disconnect: async () => {},
		}));

		await assert.rejects(syncMailboxes(event, world.ctx({ pool })), error);

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(stored.lastError, "Password rejected");
		assert.equal(stored.connectionState, world.account.connectionState);
	});

	it("records the event timestamp with the discovering phase", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		world.imap.addFolder("INBOX");
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		const update = t.mock.method(world.client.account, "update");

		await syncMailboxes(event, world.ctx());

		assert.deepEqual(
			update.mock.calls.find(
				(call) =>
					call.arguments[1].syncPhase === SyncPhase.discovering_mailboxes,
			)?.arguments,
			[
				accountId,
				{
					syncPhase: SyncPhase.discovering_mailboxes,
					syncRequestedAt: event.timestamp,
				},
			],
		);
		assert.equal(
			(await world.client.account.get(accountId)).syncRequestedAt,
			event.timestamp,
		);
	});

	it("records the event timestamp when discovery fails before the discovering phase", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		const error = new Error("Connection unavailable");
		const pool = world.connectVia(() => ({
			getConnection: async () => {
				throw error;
			},
			disconnect: async () => {},
		}));

		await assert.rejects(syncMailboxes(event, world.ctx({ pool })), error);

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncPhase, SyncPhase.error);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.lastError, "Connection unavailable");
	});
});

const syncEveryFolder = async (world: World): Promise<void> => {
	const { accountId } = world.account;
	for (const { mailboxId } of await world.client.mailbox.listAllByAccount(
		accountId,
	)) {
		await syncMessages(
			{
				type: "SYNC_MESSAGES",
				eventId: `evt-${mailboxId}`,
				timestamp: Date.now(),
				accountId,
				mailboxId,
			},
			world.ctx(),
		);
	}
};

describe("which folders a round enqueues", () => {
	for (const condstore of [true, false]) {
		const server = condstore ? "with CONDSTORE" : "without CONDSTORE";

		const settledWorld = async (t: TestContext): Promise<World> => {
			const store = await openStore();
			t.after(store.close);
			const world = await store.world();
			world.imap.condstore = condstore;
			for (const path of ["INBOX", "Sent", "Archive"]) {
				await world.folder(path);
				world.imap.deliver(path, mail(`<${path}@example.com>`));
			}
			await syncEveryFolder(world);
			await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());
			await syncEveryFolder(world);
			world.queue.sent.length = 0;
			return world;
		};

		const enqueuedPaths = async (world: World) => {
			const folders = await world.client.mailbox.listAllByAccount(
				world.account.accountId,
			);
			return world
				.queued()
				.filter((body) => body.type === "SYNC_MESSAGES")
				.map(
					(body) =>
						folders.find((folder) => folder.mailboxId === body.mailboxId)
							?.fullPath,
				);
		};

		it(`none when every STATUS is equal, and completes the round (${server})`, async (t) => {
			const world = await settledWorld(t);
			const { accountId } = world.account;

			await syncMailboxes(discoveryEvent(accountId), world.ctx());

			assert.deepEqual(await enqueuedPaths(world), []);
			const account = await world.client.account.get(accountId);
			assert.equal(account.syncPhase, SyncPhase.complete);
			assert.equal(account.mailboxCountSynced, account.mailboxCountTotal);
		});

		it(`only the folder with a higher uidNext (${server})`, async (t) => {
			const world = await settledWorld(t);
			world.imap.deliver("Archive", mail("<new@example.com>"));

			await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());

			assert.deepEqual(await enqueuedPaths(world), ["Archive"]);
		});
	}
});

describe("drainPendingFlagPushes (issue #1273)", () => {
	let store: Awaited<ReturnType<typeof openStore>>;

	before(async () => {
		store = await openStore();
	});

	after(() => store.close());

	const marker = (w: World, mailboxId: string, messageId: string) =>
		w.client.flagPush.put({
			messageId,
			flagName: "\\Seen",
			accountId: w.account.accountId,
			accountConfigId: w.account.accountConfigId,
			mailboxId,
			operation: "add",
		});

	it("re-arms the markers stuck before their wake-up and leaves the ones a driver owns", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await marker(w, inbox.mailboxId, "msg-pending");
		await marker(w, inbox.mailboxId, "msg-queued");
		await w.client.flagPush.updateState("msg-queued", "\\Seen", "queued");
		await marker(w, inbox.mailboxId, "msg-processing");
		await w.client.flagPush.updateState(
			"msg-processing",
			"\\Seen",
			"processing",
		);

		await drainPendingFlagPushes(
			w.client.flagPush,
			w.account,
			w.log,
			emitFrom(w.ctx()),
		);

		assert.deepEqual(
			w
				.queued()
				.filter((body) => body.type === "FLAG_PUSH")
				.map((body) => body.messageId),
			["msg-pending"],
		);
	});

	it("keeps re-arming the others when one re-arm fails, and says so loudly", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await marker(w, inbox.mailboxId, "will-fail");
		await marker(w, inbox.mailboxId, "will-succeed");
		const armed: string[] = [];

		await drainPendingFlagPushes(
			w.client.flagPush,
			w.account,
			w.log,
			async (event) => {
				const { messageId } = event as unknown as { messageId: string };
				if (messageId === "will-fail") throw new Error("queue down");
				armed.push(messageId);
			},
		);

		assert.deepEqual(armed, ["will-succeed"]);
		assert.equal(
			w.logs.filter(
				(line) => line.fields.alert === "flag_push_drain_rearm_failed",
			).length,
			1,
		);
	});
});
