import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Db } from "../db.js";
import { messageTable } from "../schema/message-data.js";
import { createTestDb, randomId } from "../test-db.js";
import { MessageFlagPushRepo } from "./i4-message-flag-push.js";

describe("MessageFlagPushRepo (relational counterpart to MessageFlagPushService)", () => {
	let db: Db;
	let close: () => Promise<void>;
	let repo: MessageFlagPushRepo;

	const seedInput = (
		overrides: Partial<{
			messageId: string;
			flagName: string;
			accountId: string;
			accountConfigId: string;
			mailboxId: string;
			operation: "add" | "remove";
		}> = {},
	) => ({
		messageId: randomId(),
		flagName: "\\Seen",
		accountId: randomId(),
		accountConfigId: randomId(),
		mailboxId: randomId(),
		operation: "add" as const,
		...overrides,
	});

	const seedMail = async ({
		messageId,
		mailboxId,
	}: ReturnType<typeof seedInput>) => {
		await db.insert(messageTable).values({
			messageId,
			mailboxId,
			uid: 1,
			sequenceNumber: 1,
			rfc822Size: 1,
			internalDate: 0,
			envelopeId: randomId(),
			rootBodyPartId: randomId(),
			createdAt: 0,
			updatedAt: 0,
		});
	};

	before(async () => {
		({ db, close } = await createTestDb());
		repo = new MessageFlagPushRepo(db as never);
	});

	after(async () => {
		await close();
	});

	test("find returns null when no marker exists — the normal steady state", async () => {
		const found = await repo.find(randomId(), "\\Seen");
		assert.equal(found, null);
	});

	test("put then find round-trips the marker, using the composite (messageId, flagName) key, defaulting state to pending", async () => {
		const input = seedInput();
		await repo.put(input);

		const found = await repo.find(input.messageId, input.flagName);
		assert.ok(found);
		assert.equal(found?.messageId, input.messageId);
		assert.equal(found?.flagName, input.flagName);
		assert.equal(found?.mailboxId, input.mailboxId);
		assert.equal(found?.operation, "add");
		assert.equal(found?.state, "pending");
	});

	test("a pending Seen marker and a pending Flagged marker on the SAME message coexist independently", async () => {
		const messageId = randomId();
		await repo.put(
			seedInput({ messageId, flagName: "\\Seen", operation: "add" }),
		);
		await repo.put(
			seedInput({ messageId, flagName: "\\Flagged", operation: "remove" }),
		);

		const seenMarker = await repo.find(messageId, "\\Seen");
		const starMarker = await repo.find(messageId, "\\Flagged");

		assert.equal(seenMarker?.operation, "add");
		assert.equal(starMarker?.operation, "remove");

		await repo.put(
			seedInput({ messageId, flagName: "\\Seen", operation: "remove" }),
		);
		const starMarkerAfter = await repo.find(messageId, "\\Flagged");
		assert.equal(
			starMarkerAfter?.operation,
			"remove",
			"the star marker must survive a later flip of the read-state field",
		);
	});

	test("markTried keeps the time of the first try, also when a wake-up is sent again", async () => {
		const put = await repo.put(seedInput());
		const read = async () => {
			const found = await repo.find(put.messageId, put.flagName);
			assert.ok(found);
			return found;
		};

		await repo.markWoken(put);
		assert.equal((await read()).state, "queued");
		await repo.markTried(put);
		const first = await read();
		assert.equal(first.state, "processing");

		await setTimeout(5);
		await repo.markUntried(put);
		await repo.markWoken(first);
		assert.deepEqual(await read(), { ...first, state: "retrying" });
		await repo.markTried(put);
		assert.deepEqual(await read(), first);
	});

	test("markWoken leaves a marker alone that a worker had since it was read", async () => {
		const put = await repo.put(seedInput());
		await setTimeout(5);
		await repo.markUntried(put);

		await repo.markWoken(put);

		const found = await repo.find(put.messageId, put.flagName);
		assert.equal(found?.state, "pending");
	});

	test("delete and markTried leave a later change of the same flag alone, also one with the same operation", async () => {
		const input = seedInput();
		const first = await repo.put(input);
		await setTimeout(5);
		const second = await repo.put(input);

		await repo.markTried(first);
		await repo.delete(first);

		assert.deepEqual(await repo.find(input.messageId, input.flagName), second);
	});

	test("put resets state back to pending — a fresh flip always starts a new lifecycle", async () => {
		const input = seedInput();
		await repo.markTried(await repo.put(input));

		await repo.put(
			seedInput({ messageId: input.messageId, flagName: input.flagName }),
		);

		const found = await repo.find(input.messageId, input.flagName);
		assert.equal(found?.state, "pending");
	});

	test("put resets createdAt too — a stale createdAt would misread as a stuck deferred marker later", async () => {
		const input = seedInput();
		const first = await repo.put(input);

		await setTimeout(5);

		const second = await repo.put(
			seedInput({
				messageId: input.messageId,
				flagName: input.flagName,
				operation: "remove",
			}),
		);

		assert.ok(
			second.createdAt > first.createdAt,
			"a replacing put must start a fresh lifecycle, not inherit the row it replaces",
		);
	});

	test("put is idempotent — a later flip of the SAME field replaces the marker", async () => {
		const messageId = randomId();
		const flagName = "\\Seen";

		await repo.put(seedInput({ messageId, flagName, operation: "add" }));
		await repo.put(seedInput({ messageId, flagName, operation: "remove" }));

		const found = await repo.find(messageId, flagName);
		assert.equal(found?.operation, "remove");
	});

	test("delete clears the marker (confirmed push / external delete)", async () => {
		const input = seedInput();
		await repo.delete(await repo.put(input));

		const found = await repo.find(input.messageId, input.flagName);
		assert.equal(found, null);
	});

	test("delete on an absent marker is a no-op, never throws", async () => {
		await assert.doesNotReject(() =>
			repo.delete({ ...seedInput(), createdAt: 1 }),
		);
	});

	test("listByAccountId returns every pending marker for the account, none for another", async () => {
		const accountId = randomId();
		const otherAccountId = randomId();

		const first = seedInput({ accountId });
		const second = seedInput({ accountId, flagName: "\\Flagged" });
		const foreign = seedInput({ accountId: otherAccountId });

		await repo.put(first);
		await repo.put(second);
		await repo.put(foreign);
		for (const input of [first, second, foreign]) await seedMail(input);

		const markers = await repo.listByAccountId(accountId);
		const messageIds = markers.map((m) => m.messageId).sort();

		assert.deepEqual(messageIds, [first.messageId, second.messageId].sort());
	});

	test("listByAccountId leaves out a marker whose mail no longer exists", async () => {
		const accountId = randomId();
		const kept = seedInput({ accountId });
		await repo.put(kept);
		await seedMail(kept);
		await repo.put(seedInput({ accountId }));

		const markers = await repo.listByAccountId(accountId);

		assert.deepEqual(
			markers.map((marker) => marker.messageId),
			[kept.messageId],
		);
	});

	test("listByAccountId returns an empty list for an account with no pending pushes", async () => {
		const markers = await repo.listByAccountId(randomId());
		assert.deepEqual(markers, []);
	});
});
