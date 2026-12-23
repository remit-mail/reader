import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import { envelopeId as deriveEnvelopeId } from "../id.js";
import {
	bodyPartParameterTable,
	bodyPartTable,
} from "../schema/message-data.js";
import type { SqliteHandle } from "../sqlite.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { sharedDatabases } from "../test-sqlite.js";
import type { DrizzleEnvelopeRepository } from "./envelope.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { createTestDb } from "./test-helpers.js";

describe("DrizzleEnvelopeRepository", () => {
	let db: Db;
	let immediate: SqliteHandle["immediate"];
	let stop: () => Promise<void>;
	let repo: DrizzleEnvelopeRepository;

	const MESSAGE_ID = "00000000-0000-0000-0000-000000000001";
	const ENVELOPE_ID = deriveEnvelopeId(MESSAGE_ID);
	const ADDRESS_ID = "00000000-0000-0000-0000-000000000003";
	const ENVELOPE_ADDR_ID = "00000000-0000-0000-0000-000000000004";
	const NOW = 1700000000000;

	before(async () => {
		({ db, immediate, stop } = await createTestDb());
		repo = createSqliteRepositories(
			sharedDatabases({ db, immediate }),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		).envelope;

		await repo.createEnvelope({
			envelopeId: ENVELOPE_ID,
			messageId: MESSAGE_ID,
			dateValue: NOW,
			dateRaw: "Mon, 14 Nov 2023 08:00:00 +0000",
			subject: "Hello World",
			messageIdValue: "<test@example.com>",
		});
	});

	after(async () => {
		await stop();
	});

	describe("getMessageData — MessageData shape", () => {
		test("envelope has 1 row with correct fields", async () => {
			const data = await repo.getMessageData(MESSAGE_ID);
			assert.equal(data.envelope.length, 1);
			const env = data.envelope[0];
			assert.equal(env.envelopeId, ENVELOPE_ID);
			assert.equal(env.messageId, MESSAGE_ID);
			assert.equal(env.dateValue, NOW);
			assert.equal(env.dateRaw, "Mon, 14 Nov 2023 08:00:00 +0000");
			assert.equal(env.subject, "Hello World");
			assert.equal(env.messageIdValue, "<test@example.com>");
		});

		test("empty collections return empty arrays", async () => {
			const data = await repo.getMessageData(MESSAGE_ID);
			assert.equal(data.messageReference.length, 0);
			assert.equal(data.envelopeAddress.length, 0);
			assert.equal(data.bodyPart.length, 0);
			assert.equal(data.bodyPartParameter.length, 0);
			assert.equal(data.rawMessageStorage.length, 0);
		});

		test("throws NotFoundError for unknown messageId", async () => {
			await assert.rejects(
				() => repo.getMessageData("00000000-0000-0000-0000-999999999999"),
				(err: Error) => {
					assert.equal(err.name, "NotFoundError");
					return true;
				},
			);
		});
	});

	test("listBodyParts and getMessageData give the parts in mail order, with the start of a related", async () => {
		const messageId = "00000000-0000-0000-0000-000000000077";
		const inMail = ["0", "1", "2", "3", "10"];
		await repo.createEnvelope({
			envelopeId: deriveEnvelopeId(messageId),
			messageId,
			dateValue: NOW,
			dateRaw: "Mon, 14 Nov 2023 08:00:00 +0000",
		});
		await db.insert(bodyPartTable).values(
			inMail.map((partPath, index) => ({
				bodyPartId: `part-${9 - index}`,
				messageId,
				partPath,
				mediaType: "TEXT" as const,
				mediaSubtype: "plain",
				transferEncoding: "7BIT" as const,
				sizeOctets: 1,
				isMultipart: false,
				createdAt: NOW,
				updatedAt: NOW,
			})),
		);

		await db.insert(bodyPartParameterTable).values({
			bodyPartParameterId: "start-of-the-root",
			messageId,
			bodyPartId: "part-9",
			parameterName: "start",
			parameterValue: "<page@example.com>",
			createdAt: NOW,
			updatedAt: NOW,
		});

		const listed = await repo.listBodyParts(messageId);
		const { bodyPart } = await repo.getMessageData(messageId);

		assert.deepEqual(
			listed.map((part) => part.partPath),
			inMail,
		);
		assert.equal(listed[0].startContentId, "page@example.com");
		assert.deepEqual(bodyPart, listed);
	});

	describe("deleteManyEnvelopes — single-transaction delete", () => {
		const DEL_MSG_ID = "00000000-0000-0000-0000-000000000099";
		const DEL_ENV_ID = deriveEnvelopeId(DEL_MSG_ID);

		before(async () => {
			await repo.createEnvelope({
				envelopeId: DEL_ENV_ID,
				messageId: DEL_MSG_ID,
				dateValue: NOW,
				dateRaw: "Mon, 14 Nov 2023 08:00:00 +0000",
			});
		});

		test("deletes the specified envelopes", async () => {
			await repo.deleteManyEnvelopes([DEL_ENV_ID]);
			await assert.rejects(
				() => repo.getMessageData(DEL_MSG_ID),
				(err: Error) => {
					assert.equal(err.name, "NotFoundError");
					return true;
				},
			);
		});

		test("no-op on empty array", async () => {
			await assert.doesNotReject(() => repo.deleteManyEnvelopes([]));
		});
	});

	describe("envelopeAddress — verifies envelopeAddress in getMessageData", () => {
		before(async () => {
			const { envelopeAddressTable } = await import(
				"../schema/message-data.js"
			);
			await db
				.insert(envelopeAddressTable)
				.values({
					envelopeAddressId: ENVELOPE_ADDR_ID,
					messageId: MESSAGE_ID,
					addressId: ADDRESS_ID,
					normalizedEmail: "alice@example.com",
					displayName: "Alice",
					addressRole: "from",
					addressOrder: 0,
					createdAt: NOW,
					updatedAt: NOW,
				})
				.onConflictDoNothing();
		});

		test("getMessageData includes envelopeAddress rows", async () => {
			const data = await repo.getMessageData(MESSAGE_ID);
			assert.ok(
				data.envelopeAddress.length >= 1,
				"should have at least one address",
			);
			const addr = data.envelopeAddress.find(
				(a) => a.envelopeAddressId === ENVELOPE_ADDR_ID,
			);
			assert.ok(addr, "should find the inserted address");
			assert.equal(addr.normalizedEmail, "alice@example.com");
			assert.equal(addr.displayName, "Alice");
			assert.equal(addr.addressRole, "from");
		});
	});
});
