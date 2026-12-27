import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { CreateMessageInput } from "@remit/data-ports";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import {
	envelopeId as deriveEnvelopeId,
	rootBodyPartId as deriveRootBodyPartId,
} from "../id.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { messageDataSchema } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { calendarSuggestionTable, messageLabelTable } from "../schema.js";
import type { SqliteHandle } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { sharedDatabases } from "../test-sqlite.js";
import type { MessageFlagPushRepo } from "./i4-message-flag-push.js";
import type { DrizzleMessageRepository } from "./message.js";
import { messageObjectsInMemory } from "./message-objects.js";

const SCHEMA = {
	...messageDataSchema,
	mailboxes: mailboxTable,
	threadMessages: threadMessageTable,
	calendarSuggestions: calendarSuggestionTable,
	messageLabels: messageLabelTable,
};

// Runs the ported message repo against a real node:sqlite database
// (RFC 036 D1). Exercises the SQLite-specific seams: the batched delete, the
// unique-violation → CreateFailedConflictError mapping, and the JSON/boolean columns.

describe("DrizzleMessageRepository (sqlite)", () => {
	let db: Db;
	let immediate: SqliteHandle["immediate"];
	let close: () => Promise<void>;
	let repo: DrizzleMessageRepository;
	let flagPushes: MessageFlagPushRepo;

	const MESSAGE_ID = "00000000-0000-0000-2222-000000000001";
	const MAILBOX_ID = "00000000-0000-0000-2222-000000000002";
	const NOW = 1700000000000;

	const BASE_INPUT = {
		messageId: MESSAGE_ID,
		mailboxId: MAILBOX_ID,
		uid: 42,
		sequenceNumber: 1,
		rfc822Size: 1024,
		internalDate: NOW,
		messageIdHeader: "<test@example.com>",
		envelopeId: deriveEnvelopeId(MESSAGE_ID),
		rootBodyPartId: deriveRootBodyPartId(MESSAGE_ID),
		status: "active" as const,
		hasListUnsubscribe: true,
		authenticity: { spf: "pass" } as unknown as never,
	};

	before(async () => {
		({ db, immediate, close } = await createSqliteTestDb(SCHEMA));
		({ message: repo, flagPush: flagPushes } = createSqliteRepositories(
			sharedDatabases({ db, immediate }),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		));
	});

	after(async () => {
		await close();
	});

	test("create returns a MessageItem", async () => {
		const item = await repo.create(BASE_INPUT);
		assert.equal(item.messageId, MESSAGE_ID);
		assert.equal(item.status, "active");
		assert.equal(item.hasListUnsubscribe, true);
	});

	test("boolean and json columns round-trip", async () => {
		const item = await repo.get(MESSAGE_ID);
		assert.equal(item.hasListUnsubscribe, true);
		assert.equal(item.movedByRemit, false);
		assert.deepEqual(item.authenticity, { spf: "pass" });
	});

	test("filterMove and placementVerdict JSONB columns round-trip through create and update", async () => {
		// The auto-moved badge for a standing-filter move depends on this
		// round-trip: body-sync writes `filterMove`, and both read paths project it
		// back through `toMessageItem` for `deriveAutoMoved` (issue #223).
		const AUTO_MOVED_ID = "00000000-0000-0000-2222-000000000003";
		const filterMove = {
			filterId: "00000000-0000-0000-2222-0000000000f1",
			sourceMailboxId: "00000000-0000-0000-2222-0000000000f2",
			destinationMailboxId: "00000000-0000-0000-2222-0000000000f3",
			decidedAt: NOW,
		};

		const created = await repo.create({
			...BASE_INPUT,
			messageId: AUTO_MOVED_ID,
			movedByRemit: true,
			filterMove: filterMove as unknown as never,
		});
		assert.deepEqual(created.filterMove, filterMove);

		const afterCreate = await repo.get(AUTO_MOVED_ID);
		assert.equal(afterCreate.movedByRemit, true);
		assert.deepEqual(afterCreate.filterMove, filterMove);

		// A later placement update must not disturb the marker, and a new marker
		// must overwrite the old one — the same JSONB-set path body-sync uses.
		const nextFilterMove = { ...filterMove, destinationMailboxId: "mb-other" };
		await repo.update(AUTO_MOVED_ID, {
			filterMove: nextFilterMove as unknown as never,
			placementVerdict: {
				action: "MoveToInbox",
				confidence: "Confident",
				fromPlacement: "junk",
				reasons: ["provider=spam"],
				dryRun: false,
				decidedAt: NOW,
			} as unknown as never,
		});

		const afterUpdate = await repo.get(AUTO_MOVED_ID);
		assert.deepEqual(afterUpdate.filterMove, nextFilterMove);
		assert.equal(afterUpdate.placementVerdict?.action, "MoveToInbox");
	});

	test("duplicate messageId throws CreateFailedConflictError", async () => {
		await assert.rejects(
			() => repo.create(BASE_INPUT),
			(err: Error) => err.name === "CreateFailedConflictError",
		);
	});

	test("upsertWithStatus reports created=false for an existing row", async () => {
		const result = await repo.upsertWithStatus(BASE_INPUT);
		assert.equal(result.created, false);
		assert.equal(result.item.messageId, MESSAGE_ID);
	});

	test("two concurrent saves of one message both succeed, one of them creating it", async () => {
		const messageId = "00000000-0000-0000-1111-000000000099";
		const input = {
			...BASE_INPUT,
			messageId,
			envelopeId: deriveEnvelopeId(messageId),
			rootBodyPartId: deriveRootBodyPartId(messageId),
		};

		const saves = await Promise.all([
			repo.upsertWithStatus(input),
			repo.upsertWithStatus(input),
		]);

		assert.deepEqual(saves.map((save) => save.created).sort(), [false, true]);
		assert.equal(saves[0]?.item.messageId, messageId);
		assert.equal(saves[1]?.item.messageId, messageId);
	});

	describe("the waiting flag changes of a mail", () => {
		const FLAGS = ["\\Seen", "\\Flagged"];

		const seedChanged = async (
			messageId: string,
			input: Partial<CreateMessageInput> = {},
		) => {
			await repo.create({ ...BASE_INPUT, messageId, ...input });
			for (const flagName of FLAGS) {
				await flagPushes.put({
					messageId,
					flagName,
					accountId: "00000000-0000-0000-2222-0000000000a1",
					accountConfigId: "00000000-0000-0000-2222-0000000000a2",
					mailboxId: MAILBOX_ID,
					operation: "add",
				});
			}
		};

		const waiting = async (messageId: string) => {
			const found = await Promise.all(
				FLAGS.map((flagName) => flagPushes.find(messageId, flagName)),
			);
			return found.flatMap((marker) => marker?.flagName ?? []);
		};

		test("go with a mail that is deleted, and no other change does", async () => {
			const erased = "00000000-0000-0000-2222-000000000021";
			const kept = "00000000-0000-0000-2222-000000000022";
			await seedChanged(erased);
			await seedChanged(kept);

			await repo.deleteMany([erased], "MayReturn");

			assert.deepEqual(await waiting(erased), []);
			assert.deepEqual(await waiting(kept), FLAGS);
		});

		test("go with the row only while it still stands at that UID", async () => {
			const messageId = "00000000-0000-0000-2222-000000000023";
			await seedChanged(messageId, { uid: 23 });

			await repo.deleteErased(
				MAILBOX_ID,
				[{ messageId, uid: 22 }],
				"MayReturn",
			);
			assert.deepEqual(await waiting(messageId), FLAGS);

			await repo.deleteErased(
				MAILBOX_ID,
				[{ messageId, uid: 23 }],
				"MayReturn",
			);
			assert.deepEqual(await waiting(messageId), []);
		});
	});

	test("delete removes the message", async () => {
		await repo.delete(MESSAGE_ID, "MayReturn");
		await assert.rejects(() => repo.get(MESSAGE_ID));
	});

	test("listMissingSearchText names stored bodies without search text, after the cursor", async () => {
		const id = (n: number): string => `00000000-0000-0000-3333-00000000000${n}`;
		for (const n of [1, 2, 3, 4]) {
			await repo.create({ ...BASE_INPUT, messageId: id(n), uid: 100 + n });
		}
		for (const n of [1, 2, 4]) {
			await repo.update(id(n), { bodyStorageKey: `file:///bodies/${n}` });
		}
		await repo.setSearchText(id(2), "already indexed");

		const ours = (rows: Array<{ messageId: string }>): string[] =>
			rows
				.map((row) => row.messageId)
				.filter((messageId) => messageId.includes("-3333-"));

		assert.deepEqual(ours(await repo.listMissingSearchText("", 100)), [
			id(1),
			id(4),
		]);
		assert.deepEqual(ours(await repo.listMissingSearchText(id(1), 100)), [
			id(4),
		]);
		assert.deepEqual(
			await repo
				.listMissingSearchText(id(1), 100)
				.then((rows) => rows.find((row) => row.messageId === id(4))),
			{
				messageId: id(4),
				bodyStorageKey: "file:///bodies/4",
			},
		);
	});
});
