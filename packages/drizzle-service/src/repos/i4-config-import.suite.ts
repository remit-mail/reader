import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import {
	type ConfigImportRun,
	type CreateAccountInput,
	filterRuleFromClauses,
} from "@remit/data-ports";
import { ImportTakenOverError } from "@remit/data-ports/errors";
import {
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
} from "@remit/domain-enums";
import { randomId } from "../id.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import type { OpenTestStores } from "../test-stores.js";
import { messageObjectsInMemory } from "./message-objects.js";

const RULE = filterRuleFromClauses({
	matchOperator: FilterMatchOperator.And,
	literalClauses: [{ field: FilterClauseField.Subject, value: "booking" }],
});

export const configImportRepoSuite = (open: OpenTestStores): void => {
	describe("ConfigImportRepo", () => {
		let close: () => Promise<void>;
		let repos: SqliteRepositories;
		let imports: SqliteRepositories["configImport"];

		before(async () => {
			const opened = await open();
			close = opened.close;
			repos = composeSqliteRepositories(
				opened.stores,
				messageObjectsInMemory(),
			);
			imports = repos.configImport;
		});

		after(() => close());

		const start = (accountConfigId: string) =>
			imports.start({ accountConfigId, schemaVersion: 4, document: {} });

		const started = async (
			accountConfigId: string,
		): Promise<ConfigImportRun> => {
			const run = await start(accountConfigId);
			assert.ok(run);
			return run;
		};

		const filterIn = (accountConfigId: string, run: ConfigImportRun) =>
			run.stores.filter.create(
				{
					accountConfigId,
					name: "Bookings",
					scope: FilterScope.Standing,
					rule: RULE,
				},
				{ importId: run.importId, accountId: "acc", folderPath: "Bookings" },
			);

		const accountInput = (accountConfigId: string): CreateAccountInput => ({
			accountId: randomId(),
			accountConfigId,
			username: "person@example.com",
			email: "person@example.com",
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: false,
			connectionState: ConnectionState.CredentialsMissing,
		});

		test("lets one of two imports started at once run", async () => {
			const accountConfigId = randomId();
			const runs = await Promise.all([
				start(accountConfigId),
				start(accountConfigId),
			]);
			assert.equal(runs.filter((run) => run !== null).length, 1);
			assert.ok(await start(randomId()), "another configuration is free");
		});

		test("refuses every other import for as long as the running one writes", async () => {
			const accountConfigId = randomId();
			const running = await started(accountConfigId);
			for (let attempt = 0; attempt < 3; attempt++) {
				assert.equal(await start(accountConfigId), null);
				await running.keepRunning();
			}
			await running.end([]);
			assert.ok(await start(accountConfigId));
		});

		test("frees the configuration when an import is discarded", async () => {
			const accountConfigId = randomId();
			await (await started(accountConfigId)).discard();
			assert.deepEqual(await imports.listByAccountConfig(accountConfigId), []);
			assert.ok(await start(accountConfigId));
		});

		test("lets the second try take over from an import that was cut off", async () => {
			const accountConfigId = randomId();
			const cutOff = await started(accountConfigId);
			await filterIn(accountConfigId, cutOff);

			assert.equal(await start(accountConfigId), null);
			const next = await started(accountConfigId);

			assert.equal(await start(accountConfigId), null);
			await next.keepRunning();
			assert.equal((await imports.get(cutOff.importId)).completedAt, 0);
		});

		test("keeps what a running import waits for where every server reads it", async () => {
			const accountConfigId = randomId();
			const awaited = async () => {
				const [row] = await imports.listPendingRefs(accountConfigId);
				return row?.unresolvedRefs.map((ref) => ref.folderPath);
			};
			await filterIn(accountConfigId, await started(accountConfigId));
			assert.deepEqual(await awaited(), ["Bookings"]);
			assert.equal(await start(accountConfigId), null);
			assert.deepEqual(await awaited(), ["Bookings"]);
			await started(accountConfigId);
			assert.deepEqual(await awaited(), ["Bookings"]);
		});

		test("writes nothing more for an import that was taken over", async () => {
			const accountConfigId = randomId();
			const late = await started(accountConfigId);
			const { stores } = late;
			const account = await stores.account.create(
				accountInput(accountConfigId),
			);
			const label = await stores.label.create({
				accountConfigId,
				name: "Work",
			});
			const filter = await filterIn(accountConfigId, late);
			await stores.accountSetting.upsert({
				accountConfigId,
				name: "kept",
				value: { kind: "Boolean", value: true },
			});
			const everything = async () => ({
				accounts: await repos.account.listAllByAccountConfig(accountConfigId),
				labels: await repos.label.listByAccountConfig(accountConfigId),
				filters: await repos.filter.listByAccountConfig(accountConfigId),
				settings:
					await repos.accountSetting.listByAccountConfig(accountConfigId),
				awaited: await imports.listPendingRefs(accountConfigId),
			});

			await start(accountConfigId);
			const next = await started(accountConfigId);
			const held = await everything();

			const writes = {
				accountConfig: () =>
					stores.accountConfig.create({ accountConfigId, userId: randomId() }),
				"account create": () =>
					stores.account.create(accountInput(accountConfigId)),
				"account update": () =>
					stores.account.update(account.accountId, { isActive: true }),
				"label create": () =>
					stores.label.create({ accountConfigId, name: "Home" }),
				"label update": () =>
					stores.label.update(accountConfigId, label.labelId, { name: "Home" }),
				"filter create": () => filterIn(accountConfigId, late),
				"filter update": () =>
					stores.filter.updateUnchanged(
						filter,
						{ name: "Receipts" },
						{
							importId: late.importId,
							accountId: "acc",
							folderPath: "Receipts",
						},
					),
				"setting upsert": () =>
					stores.accountSetting.upsert({
						accountConfigId,
						name: "kept",
						value: { kind: "Boolean", value: false },
					}),
				"setting delete": () =>
					stores.accountSetting.delete(accountConfigId, "kept"),
				check: () => late.keepRunning(),
				end: () => late.end([]),
			};
			for (const [name, write] of Object.entries(writes)) {
				await assert.rejects(write(), ImportTakenOverError, name);
			}

			assert.deepEqual(await everything(), held);
			await next.keepRunning();
		});

		test("ends Pending while a folder it named is not there", async () => {
			const run = await started(randomId());
			await run.end([
				{
					kind: ConfigImportRefKind.FolderRole,
					accountId: "acc",
					folderPath: "Sent",
					target: "Sent",
					mailboxId: "None",
				},
			]);
			const ended = await imports.get(run.importId);
			assert.equal(ended.state, ConfigImportState.Pending);
			assert.equal(ended.unresolvedRefs.length, 1);
		});
	});
};
