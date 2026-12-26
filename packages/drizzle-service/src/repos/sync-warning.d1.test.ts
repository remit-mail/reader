import assert from "node:assert/strict";
import { test } from "node:test";
import { openD1TestStore } from "../test-d1.js";
import { savedFolder } from "../test-sqlite.js";
import { SyncWarningRepo } from "./sync-warning.js";

test("claimRetry takes more mails than fit one statement", async (t) => {
	const { store, close } = await openD1TestStore("mail");
	t.after(close);
	const repo = new SyncWarningRepo(store);
	await savedFolder(store.db, "inbox");
	const keys = Array.from({ length: 25 }, (_, index) => ({
		accountConfigId: "config",
		accountId: "account",
		mailboxId: "inbox",
		uidValidity: 1,
		uid: index + 1,
		stage: "Body" as const,
	}));

	assert.equal((await repo.claimRetry(keys, 0)).length, keys.length);
	assert.deepEqual(await repo.claimRetry(keys, 0), []);
});
