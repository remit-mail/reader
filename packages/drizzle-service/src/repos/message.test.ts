import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import {
	envelopeId as deriveEnvelopeId,
	rootBodyPartId as deriveRootBodyPartId,
} from "../id.js";
import type { SqliteHandle } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createTestDb } from "../test-db.js";
import { sharedDatabases } from "../test-sqlite.js";
import type { DrizzleEnvelopeRepository } from "./envelope.js";
import type { DrizzleMessageRepository } from "./message.js";
import { messageObjectsInMemory } from "./message-objects.js";

describe("DrizzleMessageRepository", () => {
	let db: Db;
	let immediate: SqliteHandle["immediate"];
	let stop: () => Promise<void>;
	let messageRepo: DrizzleMessageRepository;
	let envelopeRepo: DrizzleEnvelopeRepository;

	const MESSAGE_ID = "00000000-0000-0000-1111-000000000001";
	const MAILBOX_ID = "00000000-0000-0000-1111-000000000002";
	const ENVELOPE_ID = deriveEnvelopeId(MESSAGE_ID);
	const ROOT_BODY_PART_ID = deriveRootBodyPartId(MESSAGE_ID);
	const NOW = 1700000000000;

	const BASE_MESSAGE_INPUT = {
		messageId: MESSAGE_ID,
		mailboxId: MAILBOX_ID,
		uid: 42,
		sequenceNumber: 1,
		rfc822Size: 1024,
		internalDate: NOW,
		messageIdHeader: "<test@example.com>",
		envelopeId: ENVELOPE_ID,
		rootBodyPartId: ROOT_BODY_PART_ID,
		status: "active" as const,
	};

	before(async () => {
		({ db, immediate, close: stop } = await createTestDb());
		const repos = createSqliteRepositories(
			sharedDatabases({ db, immediate }),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		);
		messageRepo = repos.message;
		envelopeRepo = repos.envelope;
	});

	after(async () => {
		await stop();
	});

	describe("create — writes the message row only", () => {
		test("creates a message and returns MessageItem", async () => {
			const item = await messageRepo.create(BASE_MESSAGE_INPUT);
			assert.equal(item.messageId, MESSAGE_ID);
			assert.equal(item.mailboxId, MAILBOX_ID);
			assert.equal(item.uid, 42);
			assert.equal(item.status, "active");
			assert.ok(typeof item.createdAt === "number");
			assert.ok(typeof item.updatedAt === "number");
		});

		test("duplicate messageId throws CreateFailedConflictError", async () => {
			await assert.rejects(
				() => messageRepo.create(BASE_MESSAGE_INPUT),
				(err: Error) => {
					assert.equal(err.name, "CreateFailedConflictError");
					return true;
				},
			);
		});
	});

	describe("upsert — idempotent re-create", () => {
		test("second upsert returns the same message (no duplicate)", async () => {
			const item = await messageRepo.upsert(BASE_MESSAGE_INPUT);
			assert.equal(item.messageId, MESSAGE_ID);
		});

		test("upsertWithStatus reports created=false for existing row", async () => {
			const result = await messageRepo.upsertWithStatus(BASE_MESSAGE_INPUT);
			assert.equal(result.created, false);
			assert.equal(result.item.messageId, MESSAGE_ID);
		});
	});

	describe("describe — MessageDescription shape (10 members)", () => {
		before(async () => {
			await envelopeRepo.createEnvelope({
				envelopeId: ENVELOPE_ID,
				messageId: MESSAGE_ID,
				dateValue: NOW,
				dateRaw: "Mon, 14 Nov 2023 08:00:00 +0000",
				subject: "Test Subject",
			});
		});

		test("message array has 1 row with correct fields", async () => {
			const desc = await messageRepo.describe(MESSAGE_ID);
			assert.equal(desc.message.length, 1);
			const msg = desc.message[0];
			assert.equal(msg.messageId, MESSAGE_ID);
			assert.equal(msg.mailboxId, MAILBOX_ID);
			assert.equal(msg.uid, 42);
		});

		test("envelope array has 1 row", async () => {
			const desc = await messageRepo.describe(MESSAGE_ID);
			assert.equal(desc.envelope.length, 1);
			assert.equal(desc.envelope[0].envelopeId, ENVELOPE_ID);
		});

		test("other arrays are empty (no related data inserted)", async () => {
			const desc = await messageRepo.describe(MESSAGE_ID);
			assert.equal(desc.messageFlag.length, 0);
			assert.equal(desc.messageReference.length, 0);
			assert.equal(desc.envelopeAddress.length, 0);
			assert.equal(desc.bodyPart.length, 0);
			assert.equal(desc.bodyPartParameter.length, 0);
			assert.equal(desc.rawMessageStorage.length, 0);
		});

		test("throws NotFoundError for unknown messageId", async () => {
			await assert.rejects(
				() => messageRepo.describe("00000000-0000-0000-9999-000000000000"),
				(err: Error) => {
					assert.equal(err.name, "NotFoundError");
					return true;
				},
			);
		});
	});

	describe("deleteMany — subtree delete", () => {
		const DEL_MESSAGE_ID = "00000000-0000-0000-4444-000000000001";
		const DEL_MAILBOX_ID = "00000000-0000-0000-4444-000000000002";
		const DEL_ENVELOPE_ID = deriveEnvelopeId(DEL_MESSAGE_ID);
		const DEL_ROOT_BODY_PART_ID = deriveRootBodyPartId(DEL_MESSAGE_ID);
		const FLAG_ID = "00000000-0000-0000-4444-000000000003";
		const BODY_PART_ID = "00000000-0000-0000-4444-000000000004";

		before(async () => {
			await messageRepo.create({
				messageId: DEL_MESSAGE_ID,
				mailboxId: DEL_MAILBOX_ID,
				uid: 7,
				sequenceNumber: 1,
				rfc822Size: 10,
				internalDate: NOW,
				status: "active",
			});
			await envelopeRepo.createEnvelope({
				envelopeId: DEL_ENVELOPE_ID,
				messageId: DEL_MESSAGE_ID,
				dateValue: NOW,
				dateRaw: "Mon, 14 Nov 2023 08:00:00 +0000",
				subject: "To be purged",
			});
			const { messageFlagTable, bodyPartTable } = await import(
				"../schema/message-data.js"
			);
			await db.insert(messageFlagTable).values({
				messageFlagId: FLAG_ID,
				messageId: DEL_MESSAGE_ID,
				flagName: "\\Seen",
				setAt: NOW,
				createdAt: NOW,
				updatedAt: NOW,
			});
			await db.insert(bodyPartTable).values({
				bodyPartId: BODY_PART_ID,
				messageId: DEL_MESSAGE_ID,
				partPath: "1",
				mediaType: "TEXT",
				mediaSubtype: "plain",
				transferEncoding: "7BIT",
				sizeOctets: 4,
				isMultipart: false,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});

		test("removes the message and every child row", async () => {
			await messageRepo.deleteMany([DEL_MESSAGE_ID], "MayReturn");

			await assert.rejects(() => messageRepo.get(DEL_MESSAGE_ID));

			const { messageFlagTable, bodyPartTable, envelopeTable } = await import(
				"../schema/message-data.js"
			);
			const { eq } = await import("drizzle-orm");
			assert.equal(
				(
					await db
						.select()
						.from(messageFlagTable)
						.where(eq(messageFlagTable.messageId, DEL_MESSAGE_ID))
				).length,
				0,
			);
			assert.equal(
				(
					await db
						.select()
						.from(bodyPartTable)
						.where(eq(bodyPartTable.messageId, DEL_MESSAGE_ID))
				).length,
				0,
			);
			assert.equal(
				(
					await db
						.select()
						.from(envelopeTable)
						.where(eq(envelopeTable.messageId, DEL_MESSAGE_ID))
				).length,
				0,
			);
		});

		test("deleteMany([]) is a no-op", async () => {
			await messageRepo.deleteMany([], "MayReturn");
		});
	});

	describe("continuation token rejection (#172)", () => {
		for (const [label, token] of [
			["an unparseable", "not-a-cursor"],
			["a bare number", Buffer.from("123").toString("base64url")],
			["a JSON array", Buffer.from("[1,2]").toString("base64url")],
		] as const) {
			test(`${label} token is rejected as a 400`, async () => {
				await assert.rejects(
					() =>
						messageRepo.listByMailbox("mailbox-172", {
							continuationToken: token,
						}),
					(error: unknown) => {
						assert.equal((error as { statusCode?: number }).statusCode, 400);
						assert.equal((error as Error).name, "BadRequestError");
						return true;
					},
				);
			});
		}
	});
});
