import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import type { AccountAsRead } from "@remit/data-ports";
import { eq } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { randomId } from "../id.js";
import { accountTable } from "../schema/i4-account-config.js";
import { savedAccount, savingAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { AccountSettingRepo } from "./i4-account-setting.js";

export const accountSettingRepoSuite = (open: OpenTestStores): void => {
	describe("AccountSettingRepo", () => {
		let close: () => Promise<void>;
		let db: RepositoryDb;
		let repo: AccountSettingRepo;

		before(async () => {
			const opened = await open();
			close = opened.close;
			db = opened.stores.app.db;
			repo = savingAccountConfig(
				db,
				new AccountSettingRepo(db),
				"upsert",
				"claimDailyCount",
			);
		});

		after(async () => {
			await close();
		});

		test("upsert and get", async () => {
			const accountConfigId = randomId();
			await repo.upsert({
				accountConfigId,
				name: "Theme",
				value: { kind: "String", value: "dark" },
			});

			const setting = await repo.get(accountConfigId, "Theme");
			assert.ok(setting);
			assert.equal(setting.name, "Theme");
			assert.deepEqual(setting.value, { kind: "String", value: "dark" });

			await repo.delete(accountConfigId, "Theme");
		});

		test("upsert is idempotent (overwrites)", async () => {
			const accountConfigId = randomId();
			await repo.upsert({
				accountConfigId,
				name: "Density",
				value: { kind: "String", value: "compact" },
			});
			await repo.upsert({
				accountConfigId,
				name: "Density",
				value: { kind: "String", value: "comfortable" },
			});

			const setting = await repo.get(accountConfigId, "Density");
			assert.deepEqual(setting?.value, {
				kind: "String",
				value: "comfortable",
			});

			await repo.delete(accountConfigId, "Density");
		});

		test("get returns null when setting absent", async () => {
			const setting = await repo.get(randomId(), "Theme");
			assert.equal(setting, null);
		});

		test("listByAccountConfig returns all settings ordered by name", async () => {
			const accountConfigId = randomId();
			await repo.upsert({
				accountConfigId,
				name: "Theme",
				value: { kind: "String", value: "dark" },
			});
			await repo.upsert({
				accountConfigId,
				name: "Density",
				value: { kind: "String", value: "compact" },
			});

			const settings = await repo.listByAccountConfig(accountConfigId);
			assert.equal(settings.length, 2);
			assert.equal(settings[0].name, "Density");
			assert.equal(settings[1].name, "Theme");

			await repo.delete(accountConfigId, "Theme");
			await repo.delete(accountConfigId, "Density");
		});

		test("claimDailyCount stops at the limit and restarts on a new date", async () => {
			const accountConfigId = randomId();
			const claim = (date: string) =>
				repo.claimDailyCount({
					accountConfigId,
					name: "ClassificationUsage#account",
					date,
					limit: 2,
				});

			assert.deepEqual(await claim("2026-11-09"), {
				state: "Claimed",
				calls: 1,
			});
			assert.deepEqual(await claim("2026-11-09"), {
				state: "Claimed",
				calls: 2,
			});
			assert.deepEqual(await claim("2026-11-09"), { state: "AtLimit" });
			assert.deepEqual(await claim("2026-11-10"), {
				state: "Claimed",
				calls: 1,
			});

			const stored = await repo.get(
				accountConfigId,
				"ClassificationUsage#account",
			);
			assert.deepEqual(stored?.value, {
				kind: "DailyCount",
				value: { date: "2026-11-10", calls: 1 },
			});
		});

		test("claimDailyCount never counts past the limit when claims race", async () => {
			const accountConfigId = randomId();
			const name = "ClassificationUsage#account";

			const claims = await Promise.all(
				Array.from({ length: 20 }, () =>
					repo.claimDailyCount({
						accountConfigId,
						name,
						date: "2026-11-10",
						limit: 5,
					}),
				),
			);

			assert.equal(
				claims.filter((claim) => claim.state === "Claimed").length,
				5,
			);
			assert.deepEqual((await repo.get(accountConfigId, name))?.value, {
				kind: "DailyCount",
				value: { date: "2026-11-10", calls: 5 },
			});
		});

		test("delete removes the setting", async () => {
			const accountConfigId = randomId();
			await repo.upsert({
				accountConfigId,
				name: "Theme",
				value: { kind: "Boolean", value: true },
			});
			await repo.delete(accountConfigId, "Theme");

			const setting = await repo.get(accountConfigId, "Theme");
			assert.equal(setting, null);
		});

		test("a setting of an account changes only while that account is there", async () => {
			const accountConfigId = randomId();
			const accountId = await savedAccount(db);
			const row = eq(accountTable.accountId, accountId);
			const [account] = await db.select().from(accountTable).where(row);
			assert.ok(account);
			const name = `AccountSignaturePlainText#${accountId}`;
			const save = (from: AccountAsRead, value: string) =>
				repo.upsertOfAccount(from, {
					accountConfigId,
					name,
					value: { kind: "String", value },
				});
			const stored = async () =>
				(await repo.get(accountConfigId, name))?.value.value;

			await save(account, "first");
			await save(account, "newest");
			assert.equal(await stored(), "newest");

			const sameIdBefore = { accountId, createdAt: account.createdAt - 1 };
			await save(sameIdBefore, "late");
			await repo.deleteOfAccount(sameIdBefore, accountConfigId, name);
			assert.equal(await stored(), "newest");

			await repo.deleteOfAccount(account, accountConfigId, name);
			assert.equal(await stored(), undefined);

			await db.update(accountTable).set({ deletedAt: 1 }).where(row);
			await save(account, "late");
			await db.delete(accountTable).where(row);
			await save(account, "late");
			assert.equal(await stored(), undefined);
		});
	});
};
