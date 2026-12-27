import assert from "node:assert/strict";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import type {
	AccountConfigItem,
	AccountConfigRemoval,
} from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { base36uuid } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { CalendarSource } from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	syncStores,
} from "@remit/drizzle-service";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import { cascadeServicesOf } from "../cascade.js";
import { buildRelationalDeletionCapabilities } from "../compose-relational.js";
import type { DeletionCapabilities } from "../deletion-port.js";
import type { AccountDeleteFinalizeEvent } from "../events.js";
import {
	finalizeAccountDelete,
	processAccountDelete,
} from "./account-delete.js";

const exists = (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		() => false,
	);

const writeUnder = async (base: string, key: string): Promise<string> => {
	const full = join(base, key);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, "x");
	return full;
};

describe("account delete on a host that runs the finalize step from its own queue", () => {
	const previousStoragePath = process.env.STORAGE_LOCAL_PATH;
	let directory: string;
	let close: () => Promise<void>;
	let repositories: ReturnType<typeof composeSqliteRepositories>;

	before(async () => {
		directory = await mkdtemp(join(tmpdir(), "remit-account-delete-"));
		process.env.STORAGE_LOCAL_PATH = join(directory, "storage");
		const databases = await openSqliteDatabases(
			createShippedSqliteFiles(directory),
		);
		close = databases.close;
		repositories = composeSqliteRepositories(
			syncStores(databases, NODE_SQLITE_LIMITS),
			messageObjectsInMemory(),
		);
	});

	after(async () => {
		await close();
		if (previousStoragePath === undefined)
			delete process.env.STORAGE_LOCAL_PATH;
		else process.env.STORAGE_LOCAL_PATH = previousStoragePath;
	});

	it("signs out, queues the finalize step, and the finalize step erases the tenant", async () => {
		const accountConfig = await repositories.accountConfig.create({
			userId: "user000000000000000000001",
		});
		const { accountConfigId } = accountConfig;
		await repositories.accountExportRequest.create({
			accountConfigId,
			userId: accountConfig.userId,
			state: "Ready",
		});
		await repositories.label.create({ accountConfigId, name: "Receipts" });
		await repositories.accountConfig.update(accountConfigId, {
			deletedAt: Date.now(),
		});
		const storage = process.env.STORAGE_LOCAL_PATH ?? "";
		const stored = [
			await writeUnder(storage, `accounts/${accountConfigId}/a/body.eml`),
			await writeUnder(storage, `exports/${accountConfigId}/e/export.zip`),
		];

		const services = cascadeServicesOf(repositories);
		const capabilities = buildRelationalDeletionCapabilities();
		const queue = recordingQueue();
		const signedOut: string[] = [];

		await processAccountDelete(
			{ type: "AccountDelete", accountConfigId, userId: "auth-user-1" },
			noopLogger,
			{
				services,
				signOut: async (userId) => {
					signedOut.push(userId);
				},
				enqueueFinalize: (event) => queue.send({ body: event }),
			},
		);
		assert.deepEqual(signedOut, ["auth-user-1"]);
		const [queued] = queue.sent;
		assert.deepEqual(queued?.body, {
			type: "FinalizeAccountDelete",
			accountConfigId,
		});

		const finalize: AccountDeleteFinalizeEvent = {
			type: "FinalizeAccountDelete",
			accountConfigId,
		};
		await finalizeAccountDelete(finalize, noopLogger, {
			services,
			capabilities,
		});

		assert.deepEqual(
			await repositories.accountConfig.get([accountConfigId]),
			[],
		);
		assert.deepEqual(
			(
				await repositories.accountExportRequest.listByAccountConfig(
					accountConfigId,
				)
			).items,
			[],
		);
		assert.deepEqual(
			await repositories.label.listByAccountConfig(accountConfigId),
			[],
		);
		for (const path of stored) {
			assert.equal(await exists(path), false, `${path} must be deleted`);
		}

		await finalizeAccountDelete(finalize, noopLogger, {
			services,
			capabilities,
		});
	});

	const storedBy = (accountConfigId: string, name: string) => [
		`accounts/${accountConfigId}/${name}/body.eml`,
		`exports/${accountConfigId}/${name}/export.zip`,
	];

	/** An account config with a label, a calendar and two stored files. */
	const accountWith = async (accountConfigId: string, name: string) => {
		const config = await ensureAccountConfig(
			repositories.accountConfig,
			accountConfigId,
		);
		await repositories.label.create({ accountConfigId, name });
		await repositories.calendarCollection.create({
			accountConfigId,
			urlSegment: name,
			displayName: name,
			source: CalendarSource.Default,
		});
		for (const key of storedBy(accountConfigId, name)) {
			await writeUnder(process.env.STORAGE_LOCAL_PATH ?? "", key);
		}
		return config;
	};

	const heldBy = async (accountConfigId: string, name: string) => {
		const [config] = await repositories.accountConfig.get([accountConfigId]);
		return {
			config,
			labels: (
				await repositories.label.listByAccountConfig(accountConfigId)
			).map((label) => label.name),
			calendars: (
				await repositories.calendarCollection.listByAccountConfig(
					accountConfigId,
				)
			).map((calendar) => calendar.displayName),
			files: await Promise.all(
				storedBy(accountConfigId, name).map((key) =>
					exists(join(process.env.STORAGE_LOCAL_PATH ?? "", key)),
				),
			),
		};
	};

	const NOTHING = {
		config: undefined,
		labels: [],
		calendars: [],
		files: [false, false],
	};
	const all = (config: AccountConfigItem, name: string) => ({
		config,
		labels: [name],
		calendars: [name],
		files: [true, true],
	});

	const finalizeWith = (
		accountConfigId: string,
		capabilities: Partial<DeletionCapabilities> = {},
	): Promise<void> =>
		finalizeAccountDelete(
			{ type: "FinalizeAccountDelete", accountConfigId },
			noopLogger,
			{
				services: cascadeServicesOf(repositories),
				capabilities: {
					...buildRelationalDeletionCapabilities(),
					...capabilities,
				},
			},
		);

	const markDeleted = (accountConfigId: string) =>
		repositories.accountConfig.update(accountConfigId, {
			state: "deleting",
			deletedAt: Date.now(),
		});

	it("erases what somebody without a mailbox had, and they can start again", async () => {
		const accountConfigId = base36uuid();
		const kept = await accountWith(base36uuid(), "kept");
		await accountWith(accountConfigId, "before");
		// Calendars from before a calendar made the row.
		await repositories.accountConfig.deleteMany([accountConfigId]);

		await repositories.calendarStore.commit([
			{ kind: "RemoveAccountConfig", accountConfigId, changeIds: [] },
		]);
		await finalizeWith(accountConfigId);

		assert.deepEqual(await heldBy(accountConfigId, "before"), NOTHING);
		assert.deepEqual(
			await heldBy(kept.accountConfigId, "kept"),
			all(kept, "kept"),
		);
		const config = await accountWith(accountConfigId, "after");
		await finalizeWith(accountConfigId);
		assert.deepEqual(
			await heldBy(accountConfigId, "after"),
			all(config, "after"),
		);
	});

	it("keeps what came after the removal when its jobs run again", async () => {
		const accountConfigId = base36uuid();
		await accountWith(accountConfigId, "before");
		await markDeleted(accountConfigId);
		await finalizeWith(accountConfigId);
		assert.deepEqual(await heldBy(accountConfigId, "before"), NOTHING);

		const config = await accountWith(accountConfigId, "after");
		await finalizeWith(accountConfigId);
		await processAccountDelete(
			{ type: "AccountDelete", accountConfigId, userId: "auth-user-2" },
			noopLogger,
			{
				services: cascadeServicesOf(repositories),
				signOut: () => assert.fail("signed out"),
				enqueueFinalize: () => assert.fail("queued"),
			},
		);

		assert.deepEqual(
			await heldBy(accountConfigId, "after"),
			all(config, "after"),
		);
	});

	it("ends a removal that was cut off, wherever it stopped", async () => {
		const real = buildRelationalDeletionCapabilities();
		const cutOff = () => Promise.reject(new Error("cut off"));
		const stops: Partial<DeletionCapabilities>[] = [
			{ eraseAccountConfig: cutOff },
			{
				eraseAccountConfig: (...args) =>
					real.eraseAccountConfig(...args).then(cutOff),
			},
			{ deleteStoragePrefix: cutOff },
			{
				deleteStoragePrefix: (prefix, log) =>
					prefix.startsWith("exports/")
						? cutOff()
						: real.deleteStoragePrefix(prefix, log),
			},
		];
		for (const stop of stops) {
			const accountConfigId = base36uuid();
			await accountWith(accountConfigId, "before");
			await markDeleted(accountConfigId);

			await assert.rejects(finalizeWith(accountConfigId, stop), /cut off/);
			await finalizeWith(accountConfigId);

			assert.deepEqual(await heldBy(accountConfigId, "before"), NOTHING);
		}
	});

	it("stops when another delivery ended the removal meanwhile", async () => {
		const real = buildRelationalDeletionCapabilities();
		const steps = [
			"assertReady",
			"invalidateContent",
			"eraseAccountConfig",
			"deleteStoragePrefix",
		] as const;
		for (const slow of steps) {
			const accountConfigId = base36uuid();
			await accountWith(accountConfigId, "before");
			await markDeleted(accountConfigId);
			let config: AccountConfigItem | undefined;

			await finalizeWith(accountConfigId, {
				[slow]: async (...args: [never, never]) => {
					await real[slow](...args);
					if (config) return;
					await finalizeWith(accountConfigId);
					config = await accountWith(accountConfigId, "after");
				},
			});

			assert.ok(config);
			assert.deepEqual(
				await heldBy(accountConfigId, "after"),
				all(config, "after"),
				slow,
			);
		}
	});

	it("deletes no row that came while a step was on its way", async () => {
		const real = buildRelationalDeletionCapabilities();
		const services = cascadeServicesOf(repositories);
		const slowSteps = {
			rows: (meanwhile: () => Promise<void>) => ({
				capabilities: {
					...real,
					eraseAccountConfig: async (
						...args: Parameters<typeof real.eraseAccountConfig>
					) => {
						await meanwhile();
						await real.eraseAccountConfig(...args);
					},
				},
				services,
			}),
			"account config": (meanwhile: () => Promise<void>) => ({
				capabilities: real,
				services: {
					...services,
					accountConfigService: Object.assign(
						Object.create(services.accountConfigService),
						{
							delete: async (removal: AccountConfigRemoval) => {
								await meanwhile();
								await services.accountConfigService.delete(removal);
							},
						},
					),
				},
			}),
		};
		for (const [step, slow] of Object.entries(slowSteps)) {
			for (const isDeletedAgain of [false, true]) {
				const accountConfigId = base36uuid();
				await accountWith(accountConfigId, "before");
				await repositories.accountConfig.update(accountConfigId, {
					state: "deleting",
					deletedAt: 1,
				});

				await finalizeAccountDelete(
					{ type: "FinalizeAccountDelete", accountConfigId },
					noopLogger,
					slow(async () => {
						await finalizeWith(accountConfigId);
						await accountWith(accountConfigId, "after");
						if (isDeletedAgain) await markDeleted(accountConfigId);
					}),
				).catch((error: unknown) => {
					assert.ok(isDeletedAgain, String(error));
				});

				const { config, labels, calendars } = await heldBy(
					accountConfigId,
					"after",
				);
				assert.ok(config, step);
				assert.deepEqual([labels, calendars], [["after"], ["after"]], step);
			}
		}
	});

	it("leaves nothing when the account is deleted once more meanwhile", async () => {
		const real = buildRelationalDeletionCapabilities();
		const steps = [
			"assertReady",
			"invalidateContent",
			"eraseAccountConfig",
			"deleteStoragePrefix",
		] as const;
		for (const slow of steps) {
			const accountConfigId = base36uuid();
			await accountWith(accountConfigId, "before");
			await repositories.accountConfig.update(accountConfigId, {
				state: "deleting",
				deletedAt: 1,
			});
			let again = false;

			await finalizeWith(accountConfigId, {
				[slow]: async (...args: [never, never]) => {
					await real[slow](...args);
					if (again) return;
					again = true;
					await finalizeWith(accountConfigId);
					await accountWith(accountConfigId, "after");
					await markDeleted(accountConfigId);
				},
			}).catch(() => finalizeWith(accountConfigId));

			assert.ok(again);
			assert.deepEqual(await heldBy(accountConfigId, "after"), NOTHING, slow);
		}
	});
});
