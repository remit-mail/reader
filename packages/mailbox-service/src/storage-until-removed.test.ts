import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AccountRemovedError } from "@remit/data-ports/errors";
import type { StorageService } from "@remit/storage-service";
import { storageUntilRemoved } from "./storage-until-removed.js";

const FILE = { accountId: "account", outboxAttachmentId: "file" };

/** What is stored once a file came, and its account was then checked with `check`. */
const storedAfter = async (check: () => void) => {
	const files = new Set<string>();
	const storage = {
		storeOutboxAttachment: async () => {
			files.add("key");
			return { storageKey: "key" };
		},
		deleteKeys: async (keys: string[]) => {
			for (const key of keys) files.delete(key);
		},
	} as unknown as StorageService;
	const outcome = await storageUntilRemoved(storage, async () => check())
		.storeOutboxAttachment(FILE as never)
		.then(
			() => "stored",
			(error: Error) => error.name,
		);
	return { outcome, files: [...files] };
};

describe("storageUntilRemoved", () => {
	test("keeps the file of an account that is there", async () => {
		assert.deepEqual(await storedAfter(() => {}), {
			outcome: "stored",
			files: ["key"],
		});
	});

	test("keeps no file of an account that was removed", async () => {
		const removed = new AccountRemovedError("account");
		assert.deepEqual(
			await storedAfter(() => {
				throw removed;
			}),
			{ outcome: removed.name, files: [] },
		);
	});

	test("keeps the file when nobody can say whether the account is there", async () => {
		assert.deepEqual(
			await storedAfter(() => {
				throw new Error("the database is away");
			}),
			{ outcome: "Error", files: ["key"] },
		);
	});
});
