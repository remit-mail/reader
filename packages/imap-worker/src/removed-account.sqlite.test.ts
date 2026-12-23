import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { NotFoundError } from "@remit/data-ports/errors";
import type { WorkerEvent } from "./events.js";
import { processEvent } from "./processor.js";
import { openStore } from "./test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const syncOf = (accountId: string): WorkerEvent => ({
	type: "SYNC_MAILBOXES",
	accountId,
	eventId: randomUUID(),
	timestamp: 0,
});

describe("a job of a removed account", () => {
	it("is done once the account's row is gone", async () => {
		const w = await store.world();
		await w.client.account.delete(w.account.accountId);

		await processEvent(syncOf(w.account.accountId), w.ctx(), 1, async () => 3);
	});

	it("still fails on something missing while the account is there", async () => {
		const w = await store.world();
		const missing = new NotFoundError("a row is missing");
		const mailbox = Object.create(w.client.mailbox, {
			listByAccount: { value: () => Promise.reject(missing) },
		});
		const ctx = w.ctx({ client: { ...w.client, mailbox } });

		await assert.rejects(
			processEvent(syncOf(w.account.accountId), ctx, 1, async () => 3),
			missing,
		);
	});
});
