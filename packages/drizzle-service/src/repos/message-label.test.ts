import assert from "node:assert";
import { after, before, describe, test } from "node:test";
import type { Db } from "../db.js";
import { createTestDb, randomId } from "../test-db.js";
import { savedMail } from "../test-sqlite.js";
import { MessageLabelRepo } from "./message-label.js";

describe("MessageLabelRepo", () => {
	let db: Db;
	let close: () => Promise<void>;
	let repo: MessageLabelRepo;

	before(async () => {
		({ db, close } = await createTestDb());
		repo = new MessageLabelRepo(db as never);
	});

	after(async () => {
		await close();
	});

	const newMail = async (): Promise<string> => {
		const messageId = randomId();
		await savedMail(db, { messageId, mailboxId: randomId() });
		return messageId;
	};

	test("apply is idempotent — the same (messageId, labelId) always derives the same row", async () => {
		const accountConfigId = randomId();
		const messageId = await newMail();
		const labelId = randomId();

		const first = await repo.apply({ accountConfigId, messageId, labelId });
		const second = await repo.apply({ accountConfigId, messageId, labelId });

		assert.equal(first.messageLabelId, second.messageLabelId);
		assert.equal(
			first.messageLabelId,
			MessageLabelRepo.deriveId(messageId, labelId),
		);

		const rows = await repo.listByMessageId(messageId);
		assert.equal(rows.length, 1);
	});

	test("appliedByFilterId is absent for a manually-applied label", async () => {
		const accountConfigId = randomId();
		const messageId = await newMail();
		const labelId = randomId();

		const row = await repo.apply({ accountConfigId, messageId, labelId });

		assert.equal(row.appliedByFilterId, undefined);
	});

	test("appliedByFilterId round-trips for a filter-applied label (RFC 034 Decision 3.3)", async () => {
		const accountConfigId = randomId();
		const messageId = await newMail();
		const labelId = randomId();
		const appliedByFilterId = randomId();

		const row = await repo.apply({
			accountConfigId,
			messageId,
			labelId,
			appliedByFilterId,
		});

		assert.equal(row.appliedByFilterId, appliedByFilterId);
	});

	test("remove deletes the derived row", async () => {
		const accountConfigId = randomId();
		const messageId = await newMail();
		const labelId = randomId();

		await repo.apply({ accountConfigId, messageId, labelId });
		await repo.remove(messageId, labelId);

		const labels = await repo.listByMessageId(messageId);
		assert.equal(labels.length, 0);
	});

	test("listByMessageId returns every label on a message", async () => {
		const accountConfigId = randomId();
		const messageId = await newMail();
		const labelIdA = randomId();
		const labelIdB = randomId();

		await repo.apply({ accountConfigId, messageId, labelId: labelIdA });
		await repo.apply({ accountConfigId, messageId, labelId: labelIdB });

		const labels = await repo.listByMessageId(messageId);
		const ids = labels.map((l) => l.labelId).sort();
		assert.deepEqual(ids, [labelIdA, labelIdB].sort());
	});

	test("listByLabelId scopes to the account and label", async () => {
		const accountConfigId = randomId();
		const labelId = randomId();
		const messageIdA = await newMail();
		const messageIdB = await newMail();
		const foreignAccountConfigId = randomId();
		const foreignMessageId = await newMail();

		await repo.apply({ accountConfigId, messageId: messageIdA, labelId });
		await repo.apply({ accountConfigId, messageId: messageIdB, labelId });
		await repo.apply({
			accountConfigId: foreignAccountConfigId,
			messageId: foreignMessageId,
			labelId,
		});

		const rows = await repo.listByLabelId(accountConfigId, labelId);
		const messageIds = rows.map((r) => r.messageId).sort();
		assert.deepEqual(messageIds, [messageIdA, messageIdB].sort());
	});

	test("listByMessageIds batch-fetches across several messages in one call", async () => {
		const accountConfigId = randomId();
		const messageIdA = await newMail();
		const messageIdB = await newMail();
		const messageIdC = await newMail();
		const labelId = randomId();

		await repo.apply({ accountConfigId, messageId: messageIdA, labelId });
		await repo.apply({ accountConfigId, messageId: messageIdB, labelId });

		const rows = await repo.listByMessageIds([
			messageIdA,
			messageIdB,
			messageIdC,
		]);
		const messageIds = rows.map((r) => r.messageId).sort();
		assert.deepEqual(messageIds, [messageIdA, messageIdB].sort());
	});

	test("listByMessageIds returns nothing for an empty list", async () => {
		const rows = await repo.listByMessageIds([]);
		assert.deepEqual(rows, []);
	});

	test("removeAllByLabelId clears every MessageLabel row for the label, scoped to the account", async () => {
		const accountConfigId = randomId();
		const labelId = randomId();
		const messageIdA = await newMail();
		const messageIdB = await newMail();
		const foreignAccountConfigId = randomId();
		const foreignMessageId = await newMail();

		await repo.apply({ accountConfigId, messageId: messageIdA, labelId });
		await repo.apply({ accountConfigId, messageId: messageIdB, labelId });
		await repo.apply({
			accountConfigId: foreignAccountConfigId,
			messageId: foreignMessageId,
			labelId,
		});

		await repo.removeAllByLabelId(accountConfigId, labelId);

		assert.deepEqual(await repo.listByMessageId(messageIdA), []);
		assert.deepEqual(await repo.listByMessageId(messageIdB), []);
		const foreignRows = await repo.listByLabelId(
			foreignAccountConfigId,
			labelId,
		);
		assert.equal(foreignRows.length, 1);
	});
});
