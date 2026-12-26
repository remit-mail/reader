import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { CreateMessageInput } from "@remit/data-ports";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import {
	envelopeId as deriveEnvelopeId,
	rootBodyPartId as deriveRootBodyPartId,
} from "../id.js";
import { messageDataSchema } from "../schema/message-data.js";
import { threadMessageTable } from "../schema/thread-message.js";
import { calendarSuggestionTable, messageLabelTable } from "../schema.js";
import type { SqliteHandle } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { sharedDatabases } from "../test-sqlite.js";
import type { MessageFlagPushRepo } from "./i4-message-flag-push.js";
import type { MessagePlacementMoveRepo } from "./i4-message-placement-move.js";
import type { DrizzleMessageRepository } from "./message.js";
import { messageObjectsInMemory } from "./message-objects.js";

const SCHEMA = {
	...messageDataSchema,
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
	let markers: MessagePlacementMoveRepo;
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
		syncStatus: "synced" as const,
		hasListUnsubscribe: true,
		authenticity: { spf: "pass" } as unknown as never,
	};

	before(async () => {
		({ db, immediate, close } = await createSqliteTestDb(SCHEMA));
		({
			message: repo,
			placementMove: markers,
			flagPush: flagPushes,
		} = createSqliteRepositories(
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

	// The state every inbound sync row is born in, and the one the re-point gate
	// in mailbox-service has to accept (#1096): the sync path supplies no
	// syncStatus and nothing later promotes what the repository writes here.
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

	test("upsertWithStatus writes pending when the caller names no syncStatus", async () => {
		const inboundId = "00000000-0000-0000-2222-000000000009";
		const { item, created } = await repo.upsertWithStatus({
			messageId: inboundId,
			mailboxId: MAILBOX_ID,
			uid: 43,
			sequenceNumber: 2,
			rfc822Size: 1024,
			internalDate: NOW,
		});

		assert.equal(created, true);
		assert.equal(item.syncStatus, "pending");
		assert.equal(item.status, "active");
	});

	// The lock of imap-mutations R3. There is no version column: the predicate
	// is over the placement fields themselves, so an unrelated write to any
	// other column cannot make a transition lose, and a placement the caller
	// did not read cannot make it win.
	describe("transitionPlacement", () => {
		const LOCK_ID = "00000000-0000-0000-2222-00000000000a";
		const OTHER_MAILBOX = "00000000-0000-0000-2222-00000000000b";

		before(async () => {
			await repo.create({
				...BASE_INPUT,
				messageId: LOCK_ID,
				uid: 7,
				status: "moving" as const,
				syncStatus: "pending" as const,
			});
		});

		test("writes the row when every named field still matches", async () => {
			const written = await repo.transitionPlacement(
				LOCK_ID,
				{ status: "moving", mailboxId: MAILBOX_ID, uid: 7 },
				{ status: "active", syncStatus: "synced", mailboxId: OTHER_MAILBOX },
			);

			assert.equal(written?.status, "active");
			assert.equal(written?.syncStatus, "synced");
			assert.equal(written?.mailboxId, OTHER_MAILBOX);
		});

		test("answers undefined and writes nothing when the row has moved on", async () => {
			const lost = await repo.transitionPlacement(
				LOCK_ID,
				{ status: "moving" },
				{ status: "deleting" },
			);

			assert.equal(lost, undefined);
			assert.equal(
				(await repo.get(LOCK_ID)).status,
				"active",
				"the loser leaves the winner's placement exactly as it found it",
			);
		});

		test("a set of from-states matches any of them", async () => {
			const written = await repo.transitionPlacement(
				LOCK_ID,
				{ status: ["moving", "active"] },
				{ syncStatus: "abandoned" },
			);

			assert.equal(written?.syncStatus, "abandoned");
		});

		test("a field the caller did not read constrains nothing", async () => {
			const written = await repo.transitionPlacement(
				LOCK_ID,
				{ uid: 7 },
				{ syncStatus: "synced" },
			);

			assert.equal(written?.syncStatus, "synced");
		});

		test("a mark another mutation made does not match", async () => {
			const lost = await repo.transitionPlacement(
				LOCK_ID,
				{ status: "active", abandonedMutation: "delete" },
				{ status: "deleting" },
			);

			assert.equal(lost, undefined);
		});

		test("a row that no longer exists loses like any other predicate", async () => {
			const lost = await repo.transitionPlacement(
				"00000000-0000-0000-2222-0000000000ff",
				{ status: "active" },
				{ status: "deleting" },
			);

			assert.equal(lost, undefined);
		});
	});

	describe("deleteIfPlacement", () => {
		const GONE_ID = "00000000-0000-0000-2222-00000000000c";

		before(async () => {
			await repo.create({
				...BASE_INPUT,
				messageId: GONE_ID,
				uid: 9,
			});
		});

		test("keeps the row when its placement no longer matches what was read", async () => {
			const deleted = await repo.deleteIfPlacement(
				GONE_ID,
				{
					mailboxId: MAILBOX_ID,
					uid: 8,
				},
				"MayReturn",
			);

			assert.equal(deleted, false);
			assert.equal((await repo.get(GONE_ID)).uid, 9);
		});

		test("deletes the row while its placement still matches", async () => {
			const deleted = await repo.deleteIfPlacement(
				GONE_ID,
				{
					mailboxId: MAILBOX_ID,
					uid: 9,
				},
				"MayReturn",
			);

			assert.equal(deleted, true);
			await assert.rejects(() => repo.get(GONE_ID));
		});
	});

	describe("claimForErase", () => {
		const TRASH_ID = "00000000-0000-0000-2222-0000000000e0";
		const ELSEWHERE_ID = "00000000-0000-0000-2222-0000000000e1";
		const LISTED_ID = "00000000-0000-0000-2222-0000000000e2";
		const SECOND_ID = "00000000-0000-0000-2222-0000000000e3";
		const MARKED = {
			mailboxId: TRASH_ID,
			uid: 30,
			status: "deleting",
		} as const;

		const claim = async (second: Partial<CreateMessageInput>) => {
			await repo.deleteMany([LISTED_ID, SECOND_ID], "MayReturn");
			const listed = await repo.create({
				...BASE_INPUT,
				...MARKED,
				messageId: LISTED_ID,
			});
			await repo.create({
				...BASE_INPUT,
				...MARKED,
				...second,
				messageId: SECOND_ID,
			});
			const claimed = await repo.claimForErase(TRASH_ID, [listed]);
			return claimed.map((row) => row.messageId);
		};

		test("takes the row of a mail beside another mail", async () => {
			assert.deepEqual(await claim({ uid: 31 }), [LISTED_ID]);
			const { status, syncStatus, abandonedMutation } =
				await repo.get(LISTED_ID);
			assert.deepEqual(
				{ status, syncStatus, abandonedMutation },
				{
					status: "deleting",
					syncStatus: "synced",
					abandonedMutation: "delete",
				},
			);
		});

		for (const [name, second] of Object.entries({
			"stands in the folder": { status: "active" },
			"is marked but not listed": {},
			"is on its way out": {
				status: "moving",
				syncStatus: "pending",
				mailboxId: ELSEWHERE_ID,
				originalMailboxId: TRASH_ID,
				originalUid: 30,
			},
		} satisfies Record<string, Partial<CreateMessageInput>>)) {
			test(`takes nothing while a second row of the mail ${name}`, async () => {
				assert.deepEqual(await claim(second), []);
			});
		}
	});

	describe("the marker of a move", () => {
		const DESTINATION_ID = "00000000-0000-0000-2222-00000000000d";

		const seedMarked = async (
			messageId: string,
			input: Partial<CreateMessageInput> = {},
		) => {
			await repo.create({ ...BASE_INPUT, messageId, ...input });
			await markers.put({
				messageId,
				accountId: "00000000-0000-0000-2222-0000000000a1",
				accountConfigId: "00000000-0000-0000-2222-0000000000a2",
				sourceMailboxId: MAILBOX_ID,
				destinationMailboxId: DESTINATION_ID,
			});
		};

		test("goes with a mail that is deleted, and no other marker does", async () => {
			const erased = "00000000-0000-0000-2222-000000000011";
			const kept = "00000000-0000-0000-2222-000000000012";
			await seedMarked(erased);
			await seedMarked(kept);

			await repo.deleteMany([erased], "MayReturn");

			assert.equal(await markers.find(erased), null);
			assert.ok(await markers.find(kept));
		});

		test("goes with the row only while the placement still matches", async () => {
			const messageId = "00000000-0000-0000-2222-000000000013";
			await seedMarked(messageId, { uid: 9 });

			await repo.deleteIfPlacement(messageId, { uid: 8 }, "MayReturn");
			assert.ok(await markers.find(messageId));

			await repo.deleteIfPlacement(messageId, { uid: 9 }, "MayReturn");
			assert.equal(await markers.find(messageId), null);
		});

		test("stays with a row on its way out when a sync removes its folder's gone mail", async () => {
			const moving = "00000000-0000-0000-2222-000000000014";
			const gone = "00000000-0000-0000-2222-000000000015";
			await seedMarked(moving, {
				uid: 14,
				status: "moving",
				mailboxId: DESTINATION_ID,
				originalMailboxId: MAILBOX_ID,
				originalUid: 14,
			});
			await seedMarked(gone, { uid: 15 });

			await repo.deleteManyIfPlacement(MAILBOX_ID, [
				{ messageId: moving, uid: 14 },
				{ messageId: gone, uid: 15 },
			]);

			assert.equal((await repo.get(moving)).status, "moving");
			assert.ok(await markers.find(moving));
			await assert.rejects(() => repo.get(gone));
			assert.equal(await markers.find(gone), null);
		});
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

		test("go with the row only while the placement still matches", async () => {
			const messageId = "00000000-0000-0000-2222-000000000023";
			await seedChanged(messageId, { uid: 23 });

			await repo.deleteIfPlacement(messageId, { uid: 22 }, "MayReturn");
			assert.deepEqual(await waiting(messageId), FLAGS);

			await repo.deleteIfPlacement(messageId, { uid: 23 }, "MayReturn");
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

	test("copyMessage gives a copy the source's search text", async () => {
		const source = "00000000-0000-0000-4444-000000000001";
		const copy = "00000000-0000-0000-4444-000000000002";
		await repo.create({ ...BASE_INPUT, messageId: source, uid: 201 });
		await repo.update(source, { bodyStorageKey: "file:///bodies/shared" });
		await repo.setSearchText(source, "the shared body");

		await repo.copyMessage(source, {
			...BASE_INPUT,
			messageId: copy,
			uid: 202,
			bodyStorageKey: "file:///bodies/shared",
		});

		const missing = await repo.listMissingSearchText("", 100);
		assert.equal(
			missing.some((row) => row.messageId === copy),
			false,
		);
	});
});
