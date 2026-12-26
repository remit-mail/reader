import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureAccountConfig } from "./account-config.js";
import { ConflictError } from "./errors.js";

test("nothing new is added to an account config that is being deleted", async () => {
	const deleted = {
		accountConfigId: "cfg-1",
		userId: "cfg-1",
		state: "deleting" as const,
		deletedAt: 1,
		createdAt: 0,
		updatedAt: 1,
	};

	await assert.rejects(
		ensureAccountConfig(
			{ get: async () => deleted, create: async () => assert.fail() },
			"cfg-1",
		),
		ConflictError,
	);
});
