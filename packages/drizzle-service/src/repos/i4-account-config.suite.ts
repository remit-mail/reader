import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import { ConflictError } from "@remit/data-ports/errors";
import { randomId } from "../id.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import type { OpenTestStores } from "../test-stores.js";
import type { AccountConfigRepo } from "./i4-account-config.js";
import { messageObjectsInMemory } from "./message-objects.js";

export const accountConfigRepoSuite = (open: OpenTestStores): void => {
	describe("AccountConfigRepo", () => {
		let close: () => Promise<void>;
		let repos: SqliteRepositories;
		let repo: AccountConfigRepo;

		before(async () => {
			const opened = await open();
			close = opened.close;
			repos = composeSqliteRepositories(
				opened.stores,
				messageObjectsInMemory(),
			);
			repo = repos.accountConfig;
		});

		after(async () => {
			await close();
		});

		test("create and get", async () => {
			const userId = randomId();
			const cfg = await repo.create({ userId, name: "My Config" });

			assert.ok(cfg.accountConfigId);
			assert.equal(cfg.userId, userId);
			assert.equal(cfg.name, "My Config");
			assert.equal(cfg.state, "active");

			const fetched = await repo.get(cfg.accountConfigId);
			assert.equal(fetched.accountConfigId, cfg.accountConfigId);

			await repo.deleteMany([cfg.accountConfigId]);
		});

		test("one of two who make the same config is told it is there", async () => {
			const input = { userId: randomId(), accountConfigId: randomId() };
			await repo.create(input);

			await assert.rejects(repo.create(input), ConflictError);
			await repo.deleteMany([input.accountConfigId]);
		});

		test("batchGet: WHERE id = ANY($1)", async () => {
			const userId = randomId();
			const c1 = await repo.create({ userId });
			const c2 = await repo.create({ userId });

			const results = await repo.get([c1.accountConfigId, c2.accountConfigId]);
			assert.equal(results.length, 2);

			await repo.deleteMany([c1.accountConfigId, c2.accountConfigId]);
		});

		test("batchGet empty array returns []", async () => {
			const results = await repo.get([]);
			assert.deepEqual(results, []);
		});

		test("get throws for missing config", async () => {
			await assert.rejects(repo.get(randomId()), /not found/i);
		});

		test("describe assembles collection (accountConfig + account + address)", async () => {
			const userId = randomId();
			const cfg = await repo.create({ userId });

			const accountRepo = repos.account;
			const addrRepo = repos.address;

			await accountRepo.create({
				accountConfigId: cfg.accountConfigId,
				username: "u",
				email: "u@test.com",
				isActive: true,
				imapHost: "imap.test.com",
				imapPort: 993,
				imapTls: true,
				imapStartTls: false,
				connectionState: "not_authenticated",
			});

			await addrRepo.createAddress({
				addressId: randomId(),
				accountConfigId: cfg.accountConfigId,
				localPart: "u",
				domain: "test.com",
				normalizedEmail: "u@test.com",
				normalizedCompound: "u@test.com:u",
			});

			const desc = await repo.describe(cfg.accountConfigId);
			assert.equal(desc.accountConfig.length, 1);
			assert.equal(desc.account.length, 1);
			assert.equal(desc.address.length, 1);

			await repo.deleteMany([cfg.accountConfigId]);
		});

		test("listAll returns all configs", async () => {
			const userId = randomId();
			const c1 = await repo.create({ userId });
			const c2 = await repo.create({ userId });

			const all = await repo.listAll();
			const ids = new Set(all.map((c) => c.accountConfigId));
			assert.ok(ids.has(c1.accountConfigId));
			assert.ok(ids.has(c2.accountConfigId));

			await repo.deleteMany([c1.accountConfigId, c2.accountConfigId]);
		});

		describe("continuation token rejection (#172)", () => {
			for (const [label, token] of [
				["an unparseable", "not-a-cursor"],
				["a bare number", Buffer.from("123").toString("base64url")],
				["a JSON array", Buffer.from("[1,2]").toString("base64url")],
			] as const) {
				test(`${label} token is rejected as a 400`, async () => {
					await assert.rejects(
						() => repo.listByUser(randomId(), { continuationToken: token }),
						(error: unknown) => {
							assert.equal((error as { statusCode?: number }).statusCode, 400);
							assert.equal((error as Error).name, "BadRequestError");
							return true;
						},
					);
				});
			}
		});
	});
};
