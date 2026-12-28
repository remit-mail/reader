import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
} from "@remit/domain-enums";
import {
	type AccountRepo,
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savingAccountConfig,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { capturingLogger, type LogLine } from "../test-helpers/test-world.js";
import { runSchedulerTick } from "./run-tick.js";

const TICK_INTERVAL_MS = 60 * 60 * 1000;
const OFFLINE_INTERVAL_MS = 12 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

let accounts: AccountRepo;
let close: () => void;

beforeEach(() => {
	const store = createShippedSqliteDb();
	close = store.close;
	accounts = savingAccountConfig(
		store.db,
		createSqliteRepositories(
			sharedDatabases(store),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		).account,
		"create",
	);
});

afterEach(() => close());

const account = async (
	name: string,
	overrides: Partial<AccountItem> = {},
	stored: { credential: boolean } = { credential: true },
): Promise<AccountItem> => {
	const created = await accounts.create({
		accountConfigId: `cfg-${name}`,
		username: `${name}@example.com`,
		email: `${name}@example.com`,
		authType: AccountAuthType.Password,
		passwordHash: stored.credential ? '{"ciphertext":"x"}' : undefined,
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	} as Parameters<AccountRepo["create"]>[0]);
	if (Object.keys(overrides).length === 0) return created;
	await accounts.update(created.accountId, overrides);
	return accounts.get(created.accountId);
};

const tick = async (
	options: Partial<Parameters<typeof runSchedulerTick>[0]> = {},
) => {
	const queue = recordingQueue();
	const { sent } = queue;
	const logs: LogLine[] = [];
	const result = await runSchedulerTick({
		accountService: accounts,
		queue: queue.fifo,
		log: capturingLogger(logs),
		tickIntervalMs: TICK_INTERVAL_MS,
		offlineIntervalMs: OFFLINE_INTERVAL_MS,
		now: NOW,
		mailboxService: { listNeverReadWithMail: async () => [] },
		endLostChanges: async () => 0,
		...options,
	});
	const enqueued = sent.map((message) => String(message.body.accountId));
	return { result, sent, enqueued, logs };
};

describe("a scheduler tick", () => {
	it("enqueues the accounts that are due and only those", async () => {
		const due = await account("due", {
			lastSyncAt: NOW - OFFLINE_INTERVAL_MS - 1,
		});
		const never = await account("never");
		await account("fresh", { lastSyncAt: NOW - 60_000 });

		const { enqueued } = await tick();

		assert.deepEqual(enqueued.sort(), [due.accountId, never.accountId].sort());
	});

	it("skips an account it cannot or should not sync, and says so once in aggregate", async () => {
		const live = await account("live");
		await account("unsyncable", { imapHost: "mail.invalid" });
		await account("reauth", {
			connectionState: ConnectionState.ReauthRequired,
		});
		await account("calendar", { syncedServices: [AccountService.Calendar] });

		const { enqueued, result, logs } = await tick();

		assert.deepEqual(enqueued, [live.accountId]);
		assert.equal(result.skipped, 3);
		assert.equal(logs.length, 1, "one aggregate line, no per-account noise");
	});

	// Issue #1120: a sync for an account with no stored credential fenced the
	// account's FIFO group for its whole visibility timeout.
	it("skips an account that stores no credential", async () => {
		const live = await account("live");
		await account("missing", {}, { credential: false });

		const { enqueued } = await tick();

		assert.deepEqual(enqueued, [live.accountId]);
	});

	it("gives each enqueued account a scheduler-namespaced, time-bucketed dedup id", async () => {
		const live = await account("live");

		const { sent } = await tick();

		const dedupId = sent[0]?.deduplicationId;
		assert.ok(
			dedupId?.startsWith(`SYNC_MAILBOXES:scheduled:${live.accountId}:`),
		);
	});

	it("sweeps every account's attachments, due a sync or not", async () => {
		const due = await account("due");
		const fresh = await account("fresh", { lastSyncAt: NOW - 60_000 });
		const swept: string[] = [];

		const { result } = await tick({
			sweepAttachments: async (item) => {
				swept.push(item.accountId);
			},
		});

		assert.deepEqual(swept.sort(), [due.accountId, fresh.accountId].sort());
		assert.equal(result.swept, 2);
	});

	// Uncontained, one storage error reaches the loop, which exits, and the
	// container restarts without ever enqueuing an account again.
	it("keeps enqueuing mail when the attachment sweep throws", async () => {
		const live = await account("live");

		const { enqueued, result } = await tick({
			sweepAttachments: async () => {
				throw new Error("AccessDenied on ListObjectsV2");
			},
		});

		assert.deepEqual(enqueued, [live.accountId]);
		assert.equal(result.sweepFailed, 1);
	});

	it("counts the erases that were lost and keeps enqueuing past one that fails", async () => {
		const live = await account("live");
		const busy = await account("busy");

		const { enqueued, result, logs } = await tick({
			endLostChanges: async (waiting) => {
				if (waiting.accountId === busy.accountId) {
					throw new Error("SQLITE_BUSY");
				}
				return 2;
			},
		});

		assert.deepEqual(enqueued.sort(), [live.accountId, busy.accountId].sort());
		assert.equal(result.notErased, 2);
		assert.equal(result.lostChangesFailed, 1);
		assert.ok(logs.some((line) => line.level === "error"));
	});

	it("goes on with an account whose mail is off and not gone yet, unless it can't be reached", async () => {
		const syncedServices = [AccountService.Calendar];
		const lastSyncAt = NOW - 60_000;
		const busy = await account("busy", { syncedServices, lastSyncAt });
		const done = await account("done", { syncedServices });
		const refused = await account("refused", {
			syncedServices,
			lastError: "Invalid credentials",
		});
		const ended: string[] = [];

		const { enqueued, result } = await tick({
			mailboxService: {
				listNeverReadWithMail: async (accountId) => {
					assert.notEqual(accountId, refused.accountId);
					return accountId === done.accountId ? [] : ["inbox"];
				},
			},
			endLostChanges: async ({ accountId }) => {
				ended.push(accountId);
				return 0;
			},
		});

		assert.deepEqual(enqueued, [busy.accountId]);
		assert.deepEqual(ended, [busy.accountId]);
		assert.equal(result.emptying, 1);
	});
});
