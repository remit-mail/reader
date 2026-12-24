import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { noopLogger } from "@remit/logger";
import type { CascadeServices } from "../cascade.js";
import type { AccountDeleteEvent } from "../events.js";
import { processAccountFanout } from "./account-fanout.js";

const buildServices = (): CascadeServices =>
	({
		accountConfigService: { get: async () => [{ userId: "user-1" }] },
		accountService: { get: async () => [{ accountId: "acc-1" }] },
		messageService: { listByAccounts: async () => ({ items: [] }) },
	}) as unknown as CascadeServices;

const signOut = async () => {};

const deleteEvent: AccountDeleteEvent = {
	type: "AccountDelete",
	accountConfigId: "cfg-1",
	userId: "user-1",
};

describe("processAccountFanout on account delete", () => {
	it("enqueues the finalize step", async () => {
		const accountFinalize = recordingQueue();

		await processAccountFanout(deleteEvent, noopLogger, {
			queues: { accountFinalize },
			services: buildServices(),
			signOut,
		});

		assert.deepEqual(
			accountFinalize.sent.map((m) => m.body.type),
			["FinalizeAccountDelete"],
		);
	});
});

describe("processAccountFanout on a removed mailbox", () => {
	it("enqueues the finalize step", async () => {
		const accountFinalize = recordingQueue();

		await processAccountFanout(
			{
				type: "AccountDataPurge",
				accountId: "acc-1",
				accountConfigId: "cfg-1",
			},
			noopLogger,
			{ queues: { accountFinalize }, services: buildServices(), signOut },
		);

		assert.deepEqual(
			accountFinalize.sent.map((m) => m.body.type),
			["FinalizeAccountDataPurge"],
		);
	});
});
