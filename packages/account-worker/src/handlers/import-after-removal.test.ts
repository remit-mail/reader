import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	deleteAccount,
	finishHalfDeletedAccounts,
} from "@remit/backend/account-deletion";
import type { RemitClient } from "@remit/backend/client";
import {
	exportConfigFor,
	importConfigFor,
} from "@remit/backend/config-operations";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { base36uuid, deriveMessageId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { ConnectionState } from "@remit/domain-enums";
import {
	composeSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	runDrizzleCascadeDelete,
	type SqliteStores,
	syncStores,
} from "@remit/drizzle-service";
import { openD1TestStores } from "@remit/drizzle-service/test-d1";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import { sql } from "drizzle-orm";
import type { DeletionCapabilities } from "../deletion-port.js";
import {
	type AccountPurgeEvent,
	processAccountPurgeEvent,
} from "../process.js";

const IDENTITY = {
	app: "reader",
	version: "v0.1.0",
	exportedAt: "2026-12-24T09:15:00+01:00",
	instance: "reader.example.com",
};

const openSqlite = async () => {
	const shipped = createShippedSqliteDb();
	return {
		stores: syncStores(sharedDatabases(shipped), NODE_SQLITE_LIMITS),
		close: async () => shipped.close(),
	};
};

const openers: Record<
	string,
	() => Promise<{ stores: SqliteStores; close: () => Promise<void> }>
> = { SQLite: openSqlite, D1: openD1TestStores };

const closers: (() => Promise<void>)[] = [];
afterEach(() => Promise.all(closers.splice(0).map((close) => close())));

/** One person with an account that has a signature, a mail, and a filter into its folder. */
const arrange = async (open: (typeof openers)[string]) => {
	const { stores, close } = await open();
	closers.push(close);
	const repos = composeSqliteRepositories(stores, messageObjectsInMemory());
	const client = repos as unknown as RemitClient;
	const accountConfigId = base36uuid();
	await ensureAccountConfig(repos.accountConfig, accountConfigId);

	/** What a sync stores: the folder, and a mail in it. */
	const sync = async (accountId: string): Promise<string> => {
		const created = await repos.mailbox.create({
			accountId,
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: "Invoices",
			uidValidity: 1,
			uidNext: 2,
			highestModseq: "0",
			messageCount: 1,
			unseenCount: 0,
			deletedCount: 0,
			totalSize: 1,
			lastSyncUid: 1,
			highWaterMarkUid: 1,
			lastMessageSyncAt: 0,
			statusRefused: false,
		});
		assert.equal(created.outcome, "Created");
		const { mailboxId } = created.mailbox;
		const messageId = deriveMessageId(accountId, "<1@example.com>");
		await repos.message.create({
			messageId,
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 1,
			internalDate: 1,
		});
		await repos.threadMessage.create({
			accountConfigId,
			threadId: "thread",
			messageId,
			mailboxId,
			uid: 1,
			referenceOrder: 0,
			internalDate: 1,
			sentDate: 1,
			subject: "invoice",
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
		return mailboxId;
	};

	const { accountId: removedId } = await repos.account.create({
		accountConfigId,
		username: "person@example.com",
		email: "person@example.com",
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	});
	await repos.accountSetting.upsert({
		accountConfigId,
		name: `AccountSignaturePlainText#${removedId}`,
		value: { kind: "String", value: "Regards" },
	});
	await repos.filter.create({
		accountConfigId,
		name: "Invoices",
		scope: "Standing",
		rule: { version: 1, test: { test: "hasWords", words: ["invoice"] } },
		actionMailboxId: await sync(removedId),
	});

	const exported = async () =>
		(await exportConfigFor(client, accountConfigId, IDENTITY)).document;
	const file = await exported();
	const importFile = (mode: "validate" | "apply" = "apply") =>
		importConfigFor(
			client,
			accountConfigId,
			{ document: file, mode, onExisting: "merge" },
			async () => [],
		);

	const removals = recordingQueue();
	const remove = async (accountId: string): Promise<void> =>
		deleteAccount(
			{ account: repos.account, queue: removals, log: noopLogger },
			await repos.account.get(accountId),
			Date.now(),
		);

	/** The whole clearing, with a hook before each delete that goes by an id. */
	const clear = async (
		accountId: string,
		before: {
			folders?: () => Promise<void>;
			files?: () => Promise<void>;
		} = {},
	): Promise<void> => {
		const jobs = recordingQueue();
		const cascadeDelete: DeletionCapabilities["cascadeDelete"] = async (
			entities,
			log,
		) => {
			if (entities.some(({ entityType }) => entityType === "Mailbox"))
				await before.folders?.();
			await runDrizzleCascadeDelete(stores, entities, log);
		};
		const deliver = (event: AccountPurgeEvent) =>
			processAccountPurgeEvent(event, {
				client,
				purgeQueue: jobs.grouped,
				capabilities: {
					assertReady: async () => {},
					signOut: async () => {},
					invalidateContent: async () => {},
					deleteStoragePrefix: async (prefix) => {
						assert.equal(prefix, `accounts/${accountConfigId}/${accountId}/`);
						await before.files?.();
					},
					cascadeDelete,
					eraseAccountConfig: async () => {},
				},
			});
		await deliver({ type: "AccountDataPurge", accountId, accountConfigId });
		for (const { body } of jobs.sent) await deliver(body as AccountPurgeEvent);
	};

	/** Every row of the three databases with this text in it. */
	const rowsWith = async (text: string): Promise<string[]> => {
		const found: string[] = [];
		for (const { db } of [stores.app, stores.mail, stores.search]) {
			const tables = await db.all<{ name: string }>(
				sql`select name from sqlite_master where type = 'table' and name not glob '_cf_*' and name not like 'thread_message_fts_%'`,
			);
			for (const { name } of tables) {
				const rows = await db.all(sql.raw(`select * from "${name}"`));
				found.push(
					...rows
						.map((row) => `${name} ${JSON.stringify(row)}`)
						.filter((row) => row.includes(text)),
				);
			}
		}
		return found.sort();
	};

	const liveIds = async (): Promise<string[]> =>
		(await repos.account.listAllByAccountConfig(accountConfigId))
			.filter(({ deletedAt }) => deletedAt === undefined)
			.map(({ accountId }) => accountId);
	const onlyLiveId = async (): Promise<string> => {
		const [accountId, ...others] = await liveIds();
		assert.ok(accountId);
		assert.deepEqual(others, []);
		return accountId;
	};

	return {
		repos,
		removedId,
		file,
		exported,
		importFile,
		sync,
		remove,
		clear,
		rowsWith,
		onlyLiveId,
	};
};

for (const [database, open] of Object.entries(openers)) {
	describe(`importing the settings after an account was removed, on ${database}`, () => {
		for (const [moment, when] of [
			["before", "before its clearing starts"],
			["folders", "while its folders are cleared"],
			["files", "while its files are cleared"],
			["after", "after its clearing"],
		] as const) {
			it(`brings the account back ${when}, and the clearing takes the old one alone`, async () => {
				const world = await arrange(open);
				const { repos, removedId, file, rowsWith } = world;
				await world.remove(removedId);

				let imported: string[] = [];
				let newId = "";
				const importAndSync = async (): Promise<void> => {
					const preview = await world.importFile("validate");
					const report = await world.importFile();
					assert.deepEqual(report.errors, []);
					assert.equal(report.applied, true);
					assert.deepEqual(report.items, preview.items);
					newId = await world.onlyLiveId();
					assert.deepEqual(report.accountsNeedingCredentials, [newId]);
					assert.deepEqual(preview.accountsNeedingCredentials, [newId]);

					const { accounts, filters } = await world.exported();
					assert.deepEqual(accounts, [
						{ ...file.accounts[0], accountId: newId, isActive: false },
					]);
					assert.deepEqual(filters[0]?.actionFolder, {
						accountId: newId,
						folderPath: "Invoices",
					});
					await world.sync(newId);
					imported = await rowsWith(newId);
				};

				if (moment === "before") await importAndSync();
				await world.clear(removedId, { [moment]: importAndSync });
				if (moment === "after") await importAndSync();

				assert.equal(newId === removedId, moment === "after");
				assert.deepEqual(await rowsWith(newId), imported);
				if (moment !== "after") assert.deepEqual(await rowsWith(removedId), []);

				// An account without a password must not pass for one half removed.
				const purges = recordingQueue();
				await finishHalfDeletedAccounts({
					account: repos.account,
					configImport: repos.configImport,
					queue: purges,
					log: noopLogger,
				});
				assert.deepEqual(purges.sent, []);
			});
		}

		it("brings it back once, however often the file is imported or the account removed", async () => {
			const world = await arrange(open);
			await world.remove(world.removedId);
			await world.importFile();
			const secondId = await world.onlyLiveId();
			await world.importFile();
			assert.equal(await world.onlyLiveId(), secondId);

			await world.remove(secondId);
			assert.deepEqual((await world.importFile()).errors, []);
			const thirdId = await world.onlyLiveId();
			await world.clear(world.removedId);
			await world.clear(secondId);
			// The record of an import keeps the folder of a filter, which is the person's.
			for (const accountId of [world.removedId, secondId]) {
				const rows = await world.rowsWith(accountId);
				assert.deepEqual(
					rows.filter((row) => !row.startsWith("config_import ")),
					[],
				);
			}

			assert.deepEqual((await world.importFile()).errors, []);
			assert.equal(await world.onlyLiveId(), thirdId);
		});
	});
}
