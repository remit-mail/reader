import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomId } from "../id.js";
import { savingAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import { AccountExportRequestRepo } from "./i4-account-export-request.js";

export const accountExportRequestRepoSuite = (open: OpenTestStores): void => {
	describe("AccountExportRequestRepo", () => {
		let close: () => Promise<void>;
		let repo: AccountExportRequestRepo;

		before(async () => {
			const opened = await open();
			close = opened.close;
			const { db } = opened.stores.app;
			repo = savingAccountConfig(
				db,
				new AccountExportRequestRepo(db),
				"create",
			);
		});

		after(async () => {
			await close();
		});

		test("a Ready request is final", async () => {
			const { accountExportRequestId } = await repo.create({
				accountConfigId: randomId(),
				userId: "requester",
				state: "Pending",
			});
			await repo.update(accountExportRequestId, { state: "Failed" });
			const ready = await repo.update(accountExportRequestId, {
				state: "Ready",
				objectKey: "first",
				expiresAt: 1,
			});
			assert.equal(ready.state, "Ready");

			for (const change of [
				{ state: "Processing" },
				{ state: "Failed", errorMessage: "late" },
				{ state: "Ready", objectKey: "second", expiresAt: 2 },
			] as const) {
				assert.deepEqual(
					await repo.update(accountExportRequestId, change),
					ready,
				);
			}
			assert.deepEqual(await repo.get(accountExportRequestId), ready);
		});

		test("a request that is gone can't be updated", async () => {
			await assert.rejects(repo.update(randomId(), { state: "Processing" }), {
				name: "NotFoundError",
			});
		});

		describe("continuation token rejection (#172)", () => {
			for (const [label, token] of [
				["an unparseable", "not-a-cursor"],
				["a bare number", Buffer.from("123").toString("base64url")],
				["a JSON array", Buffer.from("[1,2]").toString("base64url")],
			] as const) {
				test(`${label} token is rejected as a 400`, async () => {
					await assert.rejects(
						() =>
							repo.listByAccountConfig(randomId(), {
								continuationToken: token,
							}),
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
