import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SEND_CLAIM_DEAD_AFTER_MILLIS } from "@remit/data-ports/send-claim";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { capturingLogger, type LogLine } from "../test-helpers/test-world.js";
import { settleStoppedSends } from "./stopped-sends.js";

let client: ReturnType<typeof createSqliteRepositories>;
let close: () => void;
let logs: LogLine[];

beforeEach(() => {
	const store = createShippedSqliteDb();
	close = store.close;
	client = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	logs = [];
});

afterEach(() => close());

const claimed = () =>
	client.outboxMessage.create({
		accountId: "acc-1",
		accountConfigId: "cfg-1",
		fromAddress: "alice@example.com",
		toAddresses: ["bob@example.com"],
		messageIdValue: "send-1@example.com",
		status: OutboxMessageStatus.sending,
	});

const settle = (now: number) =>
	settleStoppedSends({ client, log: capturingLogger(logs) }, now);

describe("settling the sends whose worker stopped", () => {
	it("leaves a claim alone while its worker can still be sending", async () => {
		const claim = await claimed();

		const settled = await settle(
			claim.updatedAt + SEND_CLAIM_DEAD_AFTER_MILLIS - 1,
		);

		assert.equal(settled, 0);
		const row = await client.outboxMessage.get("cfg-1", claim.outboxMessageId);
		assert.equal(row.status, OutboxMessageStatus.sending);
	});

	it("gives a dead claim to the person, with the reason", async () => {
		const claim = await claimed();

		const settled = await settle(
			claim.updatedAt + SEND_CLAIM_DEAD_AFTER_MILLIS,
		);

		assert.equal(settled, 1);
		const row = await client.outboxMessage.get("cfg-1", claim.outboxMessageId);
		assert.equal(row.status, OutboxMessageStatus.unfiled);
		assert.match(String(row.lastError), /may already have been delivered/);
	});
});
