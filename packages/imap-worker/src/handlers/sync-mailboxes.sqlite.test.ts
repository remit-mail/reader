import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
	AccountAuthType,
	ConnectionState,
	MailboxCursorState,
	MessageCategory,
	SyncPhase,
} from "@remit/domain-enums";
import { sqliteDatabasePathsFromEnv } from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import { MIN_CUT_OFF } from "@remit/mailbox-service";
import { encryptRefreshToken } from "@remit/mailbox-service/account-credentials";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import { MailConnectionError } from "@remit/mailbox-service/types";
import { type EmitEvent, emitFrom } from "../emit.js";
import type {
	MessageMoveEvent,
	PlacementMovePushEvent,
	SyncMailboxesEvent,
	SyncMessageBodyEvent,
	SyncMessagesEvent,
} from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessageBody } from "./sync-message-body.js";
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

	it("ends the round without an error while the account waits for its password", async (t) => {
		const store = await openStore();
		t.after(store.close);
		const world = await store.world();
		const { accountId } = world.account;
		const event = discoveryEvent(accountId);
		await world.client.account.update(accountId, {}, ["passwordHash"]);

		await syncMailboxes(event, world.ctx());

		const stored = await world.client.account.get(accountId);
		assert.equal(stored.syncRequestedAt, event.timestamp);
		assert.equal(stored.syncPhase, SyncPhase.complete);
		assert.equal(stored.connectionState, ConnectionState.CredentialsMissing);
		assert.equal(stored.lastError, undefined);
		assert.equal(world.imap.connections, 0);
	});

	it("stamps error when the account has to be connected again", async (t) => {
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

const runQueuedFolderJobs = async (world: World): Promise<void> => {
	const jobs = world.queued().filter((body) => body.type === "SYNC_MESSAGES");
	world.queue.sent.length = 0;
	for (const job of jobs) {
		await syncMessages(job as unknown as SyncMessagesEvent, world.ctx());
	}
	world.queue.sent.length = 0;
};

const settledWorld = async (
	t: TestContext,
	{ condstore = true }: { condstore?: boolean } = {},
): Promise<World> => {
	const store = await openStore();
	t.after(store.close);
	const world = await store.world();
	world.imap.condstore = condstore;
	for (const path of ["INBOX", "Sent", "Archive"]) {
		await world.folder(path);
		world.imap.deliver(path, mail(`<${path}@example.com>`));
	}
	await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());
	await runQueuedFolderJobs(world);
	return world;
};

const folderAt = async (world: World, fullPath: string) => {
	const found = await world.client.mailbox.findByPath(
		world.account.accountId,
		fullPath,
	);
	if (!found) throw new Error(`no row at ${fullPath}`);
	return found;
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
				folders.find((folder) => folder.mailboxId === body.mailboxId)?.fullPath,
		);
};

describe("which folders a round enqueues", () => {
	for (const condstore of [true, false]) {
		const server = condstore ? "with CONDSTORE" : "without CONDSTORE";

		it(`none when every STATUS is equal, and completes the round (${server})`, async (t) => {
			const world = await settledWorld(t, { condstore });
			const { accountId } = world.account;

			await syncMailboxes(discoveryEvent(accountId), world.ctx());

			assert.deepEqual(await enqueuedPaths(world), []);
			const account = await world.client.account.get(accountId);
			assert.equal(account.syncPhase, SyncPhase.complete);
			assert.equal(account.mailboxCountSynced, account.mailboxCountTotal);
		});

		it(`only the folder with a higher uidNext (${server})`, async (t) => {
			const world = await settledWorld(t, { condstore });
			world.imap.deliver("Archive", mail("<new@example.com>"));

			await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());

			assert.deepEqual(await enqueuedPaths(world), ["Archive"]);
		});
	}

	it("a quiet folder with a queued structure repair, in a round nobody asked for", async (t) => {
		const world = await settledWorld(t);
		const { accountId } = world.account;
		const sent = await folderAt(world, "Sent");
		await world.client.account.update(accountId, { lastSyncAt: 1 });
		await world.client.mailbox.update(accountId, sent.mailboxId, {
			lastMessageSyncAt: 1,
			initialSyncCompletedAt: 1,
		});
		const [message] = await world.client.message.listAllByMailbox(
			sent.mailboxId,
		);
		const store = openSqlite({
			filename: sqliteDatabasePathsFromEnv().mail,
			mode: "open",
		});
		store.sqlite
			.prepare(
				"INSERT INTO body_structure_refetch (message_id, created_at, updated_at) VALUES (?, 1, 1)",
			)
			.run(message.messageId);
		store.close();

		await syncMailboxes(
			{ ...discoveryEvent(accountId), explicitRequest: false },
			world.ctx(),
		);

		assert.deepEqual(await enqueuedPaths(world), ["Sent"]);
	});

	it("leaves a folder with a job still queued outstanding, without a second job", async (t) => {
		const world = await settledWorld(t);
		const { accountId } = world.account;
		const sent = await folderAt(world, "Sent");
		await emitFrom(world.ctx())({
			type: "SYNC_MESSAGES",
			accountId,
			mailboxId: sent.mailboxId,
		} as Parameters<EmitEvent>[0]);
		world.imap.deliver("Archive", mail("<new@example.com>"));

		await syncMailboxes(discoveryEvent(accountId), world.ctx());

		assert.deepEqual(await enqueuedPaths(world), ["Sent", "Archive"]);
		const account = await world.client.account.get(accountId);
		assert.equal(
			(account.mailboxCountTotal ?? 0) - (account.mailboxCountSynced ?? 0),
			2,
		);
	});
});

const jobFor = (world: World, mailboxId: string): SyncMessagesEvent => ({
	type: "SYNC_MESSAGES",
	eventId: "other-job",
	timestamp: Date.now(),
	accountId: world.account.accountId,
	mailboxId,
});

const progress = async (world: World) => {
	const { syncPhase, mailboxCountSynced, mailboxCountTotal } =
		await world.client.account.get(world.account.accountId);
	return {
		syncPhase,
		outstanding: (mailboxCountTotal ?? 0) - (mailboxCountSynced ?? 0),
	};
};

describe("a folder that another mail program renamed", () => {
	/** What the person sees of a mail, by its subject. */
	const listedIn = async (world: World, fullPath: string) => {
		const { accountConfigId } = world.account;
		const { mailboxId } = await folderAt(world, fullPath);
		const labels =
			await world.client.label.listByAccountConfig(accountConfigId);
		const listed = await Promise.all(
			(await world.client.message.listAllByMailbox(mailboxId)).map(
				async ({ messageId, category }) => {
					const { subject = "", threadId } =
						await world.client.threadMessage.getByMessageId(
							accountConfigId,
							messageId,
						);
					const applied =
						await world.client.messageLabel.listByMessageId(messageId);
					const names = applied.map(
						({ labelId }) =>
							labels.find((label) => label.labelId === labelId)?.name,
					);
					return [subject, { messageId, category, threadId, names }] as const;
				},
			),
		);
		return Object.fromEntries(
			listed.sort(([one], [other]) => one.localeCompare(other)),
		);
	};

	/** Files each mail of the folder as a newsletter, under a label with its subject. */
	const file = async (world: World, fullPath: string) => {
		const { accountConfigId } = world.account;
		for (const [name, { messageId }] of Object.entries(
			await listedIn(world, fullPath),
		)) {
			const { labelId } = await world.client.label.create({
				accountConfigId,
				name,
			});
			await world.client.messageLabel.apply({
				accountConfigId,
				messageId,
				labelId,
			});
			await world.client.message.update(messageId, {
				category: MessageCategory.newsletter,
			});
		}
	};

	const round = async (world: World) => {
		await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());
		await runQueuedFolderJobs(world);
	};

	for (const when of ["after", "before"] as const) {
		const renamed = async (world: World) => {
			const archive = await folderAt(world, "Archive");
			world.imap.renameFolder("Archive", "Old mail");
			if (when === "before") {
				await world.client.mailbox.delete(
					world.account.accountId,
					archive.mailboxId,
				);
			}
			await round(world);
			await round(world);
		};

		it(`shows its mail with category, label and conversation (renamed ${when} the update)`, async (t) => {
			const world = await settledWorld(t);
			world.imap.deliver(
				"Archive",
				eml({
					"Message-ID": "<reply@example.com>",
					"In-Reply-To": "<Archive@example.com>",
					References: "<Archive@example.com>",
					Date: "Wed, 15 Nov 2023 22:13:20 +0000",
					Subject: "Re: test",
				}),
			);
			await round(world);
			await file(world, "Archive");
			const before = await listedIn(world, "Archive");
			assert.deepEqual(Object.keys(before), ["Re: test", "test"]);
			assert.equal(before["Re: test"].threadId, before.test.threadId);

			await renamed(world);

			assert.deepEqual(await listedIn(world, "Old mail"), before);
		});

		it(`gives no mail the label of another one with the same Message-ID (renamed ${when} the update)`, async (t) => {
			const world = await settledWorld(t);
			world.imap.deliver("Archive", mail("<shared@example.com>", "one"));
			await round(world);
			world.imap.deliver("INBOX", mail("<shared@example.com>", "other"));
			await round(world);
			await file(world, "Archive");
			await file(world, "INBOX");
			const inbox = await listedIn(world, "INBOX");
			const archive = await listedIn(world, "Archive");

			await renamed(world);

			assert.deepEqual(await listedIn(world, "INBOX"), inbox);
			assert.deepEqual(await listedIn(world, "Old mail"), archive);
			assert.deepEqual(archive.one.names, ["one"]);
			assert.deepEqual(inbox.other.names, ["other"]);
		});
	}
});

describe("a folder that a round counts as done from its start", () => {
	const roundForArchive = async (
		t: TestContext,
		explicitRequest: boolean,
		beforeRound: (world: World) => Promise<void> = async () => {},
	): Promise<World> => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
		await beforeRound(world);
		const { mailboxLock } = world.client;
		const slowed: typeof mailboxLock = Object.create(mailboxLock);
		slowed.listByAccount = async (accountId) => {
			t.mock.timers.tick(1000);
			return mailboxLock.listByAccount(accountId);
		};
		await syncMailboxes(
			{ ...discoveryEvent(world.account.accountId), explicitRequest },
			world.ctx({ client: { ...world.client, mailboxLock: slowed } }),
		);
		assert.deepEqual(await enqueuedPaths(world), ["Archive"]);
		t.mock.timers.tick(1000);
		return world;
	};

	const assertSentCountsOnce = async (world: World): Promise<void> => {
		const sent = await folderAt(world, "Sent");
		await syncMessages(jobFor(world, sent.mailboxId), world.ctx());
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.syncing_others,
			outstanding: 1,
		});
		await runQueuedFolderJobs(world);
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.complete,
			outstanding: 0,
		});
	};

	it("is not counted again by a later job when it had nothing new", async (t) => {
		const world = await roundForArchive(t, true, async ({ imap }) => {
			imap.deliver("Archive", mail("<new@example.com>"));
		});

		await assertSentCountsOnce(world);
	});

	it("is not counted again by a later job when it was synced only just before", async (t) => {
		const world = await roundForArchive(t, false, async (world) => {
			const { accountId } = world.account;
			const archive = await folderAt(world, "Archive");
			await world.client.account.update(accountId, { lastSyncAt: 1 });
			await world.client.mailbox.update(accountId, archive.mailboxId, {
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			});
			world.imap.deliver("Archive", mail("<new@example.com>"));
			world.imap.deliver("Sent", mail("<fresh@example.com>"));
		});

		await assertSentCountsOnce(world);
	});
});

describe("a folder that is already being synced when a round begins", () => {
	/** Runs a folder's job, and lets a new round begin once it opens the folder. */
	const beginRoundDuringJobOf = async (
		t: TestContext,
		world: World,
		mailboxId: string,
	): Promise<void> => {
		let began = false;
		const pool = world.connectVia(() => {
			const connection = world.imap.connection();
			const { openBox } = connection;
			connection.openBox = async (...box) => {
				if (!began) {
					began = true;
					t.mock.timers.tick(1000);
					await syncMailboxes(
						discoveryEvent(world.account.accountId),
						world.ctx(),
					);
					t.mock.timers.tick(1000);
				}
				return openBox(...box);
			};
			return {
				getConnection: async () => connection,
				disconnect: async () => {},
			};
		});
		await syncMessages(jobFor(world, mailboxId), world.ctx({ pool }));
	};

	it("is counted by the round's own job when the round asked for it", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
		const inbox = await folderAt(world, "INBOX");
		world.imap.deliver("INBOX", mail("<new@example.com>"));

		await beginRoundDuringJobOf(t, world, inbox.mailboxId);

		assert.deepEqual(await enqueuedPaths(world), ["INBOX"]);
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.syncing_inbox,
			outstanding: 1,
		});
		await runQueuedFolderJobs(world);
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.complete,
			outstanding: 0,
		});
	});

	it("is not counted again when the round had nothing to ask for in it", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
		const sent = await folderAt(world, "Sent");
		await world.client.account.update(world.account.accountId, {
			lastSyncAt: Date.now(),
		});
		await world.sync(sent.mailboxId);
		world.imap.deliver("Archive", mail("<new@example.com>"));

		await beginRoundDuringJobOf(t, world, sent.mailboxId);

		assert.deepEqual(await enqueuedPaths(world), ["Archive"]);
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.syncing_others,
			outstanding: 1,
		});
		const { initialSyncCompletedAt, lastMessageSyncAt } = await folderAt(
			world,
			"Sent",
		);
		assert.ok((initialSyncCompletedAt ?? 0) >= lastMessageSyncAt);
		await syncMessages(jobFor(world, sent.mailboxId), world.ctx());
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.syncing_others,
			outstanding: 1,
		});
		await runQueuedFolderJobs(world);
		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.complete,
			outstanding: 0,
		});
	});

	it("is counted when the round begins just before its job marks it as done", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
		const inbox = await folderAt(world, "INBOX");
		world.imap.deliver("INBOX", mail("<new@example.com>"));
		const { account } = world.client;
		const slowed: typeof account = Object.create(account);
		let began = false;
		slowed.get = (async (accountId: string) => {
			const read = await account.get(accountId);
			const { lastMessageSyncAt } = await folderAt(world, "INBOX");
			if (!began && lastMessageSyncAt > inbox.lastMessageSyncAt) {
				began = true;
				t.mock.timers.tick(1000);
				await syncMailboxes(discoveryEvent(accountId), world.ctx());
				t.mock.timers.tick(1000);
			}
			return read;
		}) as typeof account.get;

		await syncMessages(
			jobFor(world, inbox.mailboxId),
			world.ctx({ client: { ...world.client, account: slowed } }),
		);
		assert.deepEqual(await enqueuedPaths(world), ["INBOX"]);
		await runQueuedFolderJobs(world);

		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.complete,
			outstanding: 0,
		});
	});

	it("is counted when its job ends while the round still prepares", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1000 });
		const inbox = await folderAt(world, "INBOX");
		world.imap.deliver("INBOX", mail("<new@example.com>"));
		const { mailboxLock } = world.client;
		const slowed: typeof mailboxLock = Object.create(mailboxLock);
		slowed.listByAccount = async (accountId) => {
			const locks = await mailboxLock.listByAccount(accountId);
			t.mock.timers.tick(1000);
			await syncMessages(jobFor(world, inbox.mailboxId), world.ctx());
			t.mock.timers.tick(1000);
			return locks;
		};

		await syncMailboxes(
			discoveryEvent(world.account.accountId),
			world.ctx({ client: { ...world.client, mailboxLock: slowed } }),
		);
		await runQueuedFolderJobs(world);

		assert.deepEqual(await progress(world), {
			syncPhase: SyncPhase.complete,
			outstanding: 0,
		});
	});
});

describe("a folder that is rebuilt while a round runs", () => {
	it("is not rebuilt a second time", async (t) => {
		const world = await settledWorld(t);
		const inbox = await folderAt(world, "INBOX");
		const envelopeReads = () =>
			world.imap.commands("FETCH").filter((line) => line.endsWith(" ENVELOPE"))
				.length;
		const cursor = async () => {
			const { cursorState, uidValidity } = await folderAt(world, "INBOX");
			return { cursorState, uidValidity };
		};
		const rebuilt = { cursorState: MailboxCursorState.normal, uidValidity: 2 };
		world.imap.log.length = 0;
		const pool = world.connectVia(() => {
			const connection = world.imap.connection();
			const { listMailboxes } = connection;
			connection.listMailboxes = async (...prefix) => {
				world.imap.renumber("INBOX", 2);
				await world.sync(inbox.mailboxId);
				await world.sync(inbox.mailboxId);
				assert.deepEqual(await cursor(), rebuilt);
				return listMailboxes(...prefix);
			};
			return {
				getConnection: async () => connection,
				disconnect: async () => {},
			};
		});

		await syncMailboxes(
			discoveryEvent(world.account.accountId),
			world.ctx({ pool }),
		);

		assert.deepEqual(await cursor(), rebuilt);
		await runQueuedFolderJobs(world);
		assert.equal(envelopeReads(), 1);
	});
});

describe("flag pushes the server does not have yet", () => {
	const markers = async (world: World, messageIds: string[]) => {
		const { mailboxId } = await folderAt(world, "INBOX");
		for (const messageId of messageIds) {
			await world.client.message.create({
				messageId,
				mailboxId,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 1,
				internalDate: 0,
			});
			await world.client.flagPush.put({
				messageId,
				flagName: "\\Seen",
				accountId: world.account.accountId,
				accountConfigId: world.account.accountConfigId,
				mailboxId,
				operation: "add",
			});
		}
	};

	const rearmed = (world: World) =>
		world
			.queued()
			.filter((body) => body.type === "FLAG_PUSH")
			.map((body) => body.messageId);

	it("are re-armed by a quiet round, and a tried one by every round", async (t) => {
		const world = await settledWorld(t);
		const { accountId } = world.account;
		await markers(world, ["msg-pending", "msg-queued", "msg-processing"]);
		for (const marker of await world.client.flagPush.listUnqueuedByAccountId(
			accountId,
			0,
		)) {
			if (marker.messageId === "msg-queued") {
				await world.client.flagPush.markWoken(marker);
			}
			if (marker.messageId === "msg-processing") {
				await world.client.flagPush.markTried(marker);
			}
		}

		await syncMailboxes(discoveryEvent(accountId), world.ctx());
		await syncMailboxes(discoveryEvent(accountId), world.ctx());

		assert.deepEqual(rearmed(world).sort(), [
			"msg-pending",
			"msg-processing",
			"msg-processing",
		]);
	});

	it("wait in the store while the server is away", async (t) => {
		const world = await settledWorld(t);
		await markers(world, ["msg-pending"]);
		const pool = world.connectVia(() => ({
			getConnection: async () => {
				throw new Error("ECONNREFUSED");
			},
			disconnect: async () => {},
		}));

		await assert.rejects(
			syncMailboxes(
				discoveryEvent(world.account.accountId),
				world.ctx({ pool }),
			),
			/ECONNREFUSED/,
		);

		assert.deepEqual(rearmed(world), []);
	});

	it("are each tried when one send fails, without failing the round", async (t) => {
		const world = await settledWorld(t);
		const { accountId } = world.account;
		await markers(world, ["msg-a", "msg-b"]);
		let sends = 0;
		world.queue.answer(async () => {
			sends += 1;
			if (sends === 1) throw new Error("queue down");
		});

		await syncMailboxes(discoveryEvent(accountId), world.ctx());

		assert.deepEqual(rearmed(world).sort(), ["msg-a", "msg-b"]);
		assert.equal(
			(await world.client.account.get(accountId)).syncPhase,
			SyncPhase.complete,
		);
	});
});

describe("mail that stayed without its text", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	const askedFor = (world: World) => {
		const jobs = world
			.queued()
			.filter((body) => body.type === "SYNC_MESSAGE_BODY");
		world.queue.sent.length = 0;
		return jobs as unknown as SyncMessageBodyEvent[];
	};

	const round = async (world: World) => {
		await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());
		return askedFor(world);
	};

	const mailIn = async (world: World, path: string) => {
		const { mailboxId } = await folderAt(world, path);
		const [row] = await world.client.message.listAllByMailbox(mailboxId);
		return row;
	};

	it("gets it later, where it is, in a round that finds nothing new", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

		assert.deepEqual(await round(world), []);
		t.mock.timers.tick(DAY_MS + 1000);
		const jobs = await round(world);
		assert.equal(jobs.length, 3);
		assert.deepEqual(await round(world), []);
		for (const job of jobs) await syncMessageBody(job, world.ctx(), 1);

		for (const path of ["INBOX", "Sent", "Archive"]) {
			const row = await mailIn(world, path);
			assert.ok(row.bodyStorageKey);
			assert.deepEqual(
				await world.client.syncWarning.listByMailboxId(row.mailboxId),
				[],
			);
		}
		assert.deepEqual(await round(world), []);
	});

	it("is asked for again a day later when that request got lost", async (t) => {
		const world = await settledWorld(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		t.mock.timers.tick(DAY_MS + 1000);
		world.queue.answer(async () => {
			throw new Error("queue down");
		});
		await assert.rejects(round(world), /queue down/);
		world.queue.answer(async () => {});
		world.queue.sent.length = 0;

		assert.deepEqual(await round(world), []);
		t.mock.timers.tick(DAY_MS + 1000);
		assert.equal((await round(world)).length, 3);
	});

	it("is not asked for again when each delivery of that request died on it", async (t) => {
		const world = await settledWorld(t);
		const { attempts } = world.ctx().config;
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		t.mock.timers.tick(DAY_MS + 1000);
		const dieOn = (job: SyncMessageBodyEvent, count: number) =>
			new Promise<void>((died, reject) => {
				const storage = {
					...world.client.storage,
					storeMessageBody: () => {
						died();
						return new Promise<never>(() => {});
					},
				};
				syncMessageBody(
					job,
					world.ctx({ client: { ...world.client, storage } }),
					count,
				).catch(reject);
			});

		const jobs = await round(world);
		assert.equal(jobs.length, 3);
		for (const job of jobs) {
			for (let count = 1; count <= attempts.body; count++) {
				await dieOn(job, count);
			}
			const [warning] = await world.client.syncWarning.listByMailboxId(
				job.mailboxId,
			);
			assert.equal(warning.attempts, attempts.body);
		}

		t.mock.timers.tick(30 * DAY_MS);
		assert.deepEqual(await round(world), []);
	});

	it("is asked for once more when every job for it failed, and not again when that fails too", async (t) => {
		const world = await settledWorld(t);
		const { attempts } = world.ctx().config;
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { messageId, uid } = await mailIn(world, "INBOX");
		for (const path of ["Sent", "Archive"]) {
			const other = await mailIn(world, path);
			await world.client.message.update(other.messageId, {
				bodyStorageKey: "file:///stored",
			});
		}
		const storage = {
			...world.client.storage,
			storeMessageBody: async () => {
				throw new Error("storage is away");
			},
		};
		const failJobs = async (jobs: SyncMessageBodyEvent[]) => {
			assert.deepEqual(
				jobs.map((job) => job.messages),
				[[{ messageId, uid }]],
			);
			for (let count = 1; count <= attempts.body; count++) {
				await assert.rejects(
					syncMessageBody(
						jobs[0],
						world.ctx({ client: { ...world.client, storage } }),
						count,
					),
					/storage is away/,
				);
			}
		};
		const changedElsewhere = async (flags: string[]) => {
			world.imap.store("INBOX", [uid], flags);
			await syncMailboxes(discoveryEvent(world.account.accountId), world.ctx());
			const folderJobs = world
				.queued()
				.filter((body) => body.type === "SYNC_MESSAGES");
			world.queue.sent.length = 0;
			for (const job of folderJobs) {
				await syncMessages(job as unknown as SyncMessagesEvent, world.ctx());
			}
			return askedFor(world);
		};
		t.mock.timers.tick(DAY_MS - 60_000);
		await failJobs(await changedElsewhere(["\\Seen"]));
		await failJobs(await changedElsewhere(["\\Seen", "\\Flagged"]));

		t.mock.timers.tick(120_000);
		assert.deepEqual(await round(world), []);
		t.mock.timers.tick(DAY_MS);
		await failJobs(await round(world));

		assert.deepEqual(await round(world), []);
		t.mock.timers.tick(30 * DAY_MS);
		assert.deepEqual(await round(world), []);
	});

	it("is asked for once when its move was given back and the mail is gone", async (t) => {
		const world = await settledWorld(t);
		const { accountConfigId, accountId } = world.account;
		const { messageId, mailboxId, uid } = await mailIn(world, "INBOX");
		const archive = await folderAt(world, "Archive");
		await world.client.messageMove.moveMessage(
			accountConfigId,
			messageId,
			archive.mailboxId,
			accountId,
			mailboxId,
		);
		const move = world.queued().find(({ type }) => type === "MESSAGE_MOVE");
		world.imap.expunge("INBOX", uid);
		await handleMessageMove(
			move as unknown as MessageMoveEvent,
			world.ctx(),
			1,
		);
		const { attempts } = world.ctx().config;
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		t.mock.timers.tick(DAY_MS + 1000);
		const jobsForIt = async () =>
			(await round(world)).filter((job) => job.messageIds.includes(messageId));

		const [job] = await jobsForIt();
		for (let count = 1; count < attempts.body; count++) {
			await assert.rejects(syncMessageBody(job, world.ctx(), count));
		}
		await syncMessageBody(job, world.ctx(), attempts.body);
		world.imap.deliver("INBOX", mail("<new@example.com>"));
		await world.sync(mailboxId);

		assert.ok(await world.row(messageId));
		assert.deepEqual(await jobsForIt(), []);
	});

	it("is asked for once when it fell below what a large folder shows", async (t) => {
		const world = await settledWorld(t);
		const { messageId, mailboxId, uid } = await mailIn(world, "INBOX");
		for (let mails = 0; mails < MIN_CUT_OFF; mails += 1) {
			world.imap.deliver("INBOX", mail(`<${mails}@example.com>`));
		}
		world.imap.expunge("INBOX", uid);
		await world.sync(mailboxId);
		world.queue.sent.length = 0;
		const { attempts } = world.ctx().config;
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		t.mock.timers.tick(DAY_MS + 1000);
		// The newer mail has its text, so the one round asks for this mail.
		for (const row of await world.client.message.listAllByMailbox(mailboxId)) {
			if (row.messageId === messageId) continue;
			await world.client.message.update(row.messageId, {
				bodyStorageKey: "file:///stored",
			});
		}
		const jobsForIt = async () =>
			(await round(world)).filter((job) => job.messageIds.includes(messageId));

		const [job] = await jobsForIt();
		for (let count = 1; count < attempts.body; count++) {
			await assert.rejects(syncMessageBody(job, world.ctx(), count));
		}
		await syncMessageBody(job, world.ctx(), attempts.body);
		const search = world
			.queued()
			.find(({ type }) => type === "PLACEMENT_MOVE_PUSH");
		await handlePlacementMovePush(
			search as unknown as PlacementMovePushEvent,
			world.ctx(),
			1,
		);
		world.imap.deliver("INBOX", mail("<new@example.com>"));
		await world.sync(mailboxId);

		assert.ok(await world.row(messageId));
		assert.deepEqual(await jobsForIt(), []);
	});
});
