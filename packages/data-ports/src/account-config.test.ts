import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureAccountConfig } from "./account-config.js";
import { ConflictError, NotFoundError } from "./errors.js";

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

test("a row that another request made and marked meanwhile is refused too", async () => {
	const deleted = {
		accountConfigId: "cfg-1",
		userId: "cfg-1",
		state: "deleting" as const,
		deletedAt: 1,
		createdAt: 0,
		updatedAt: 1,
	};
	const reads = [
		() => Promise.reject(new NotFoundError("no row yet")),
		async () => deleted,
	];

	await assert.rejects(
		ensureAccountConfig(
			{
				get: async () => (reads.shift() ?? assert.fail)(),
				create: async () => {
					throw new ConflictError("made meanwhile");
				},
			},
			"cfg-1",
		),
		/still being deleted/,
	);
});
