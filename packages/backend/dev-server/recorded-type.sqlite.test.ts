import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { BodyPartUpsertInput } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { OutboxMessageStatus } from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savedAccount,
	savedFolder,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { OutboxAttachmentService } from "@remit/mailbox-service";
import {
	buildBodyPartKey,
	buildOutboxAttachmentKey,
	type StorageService,
} from "@remit/storage-service";
import { type ContentRecords, recordedType } from "./content-handler.js";

const OWNER = deriveAccountConfigId("recorded-type");
const MESSAGE = "message1";
const FILE = "file1";

describe("the recorded type of a stored file", () => {
	const store = createShippedSqliteDb();
	let records: ContentRecords;
	let accountId: string;
	let draftId: string;

	before(async () => {
		const repos = createSqliteRepositories(
			sharedDatabases(store),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		);
		records = {
			envelope: repos.envelope,
			outboxAttachment: new OutboxAttachmentService({
				outboxMessageService: repos.outboxMessage,
				outboxAttachmentService: repos.outboxAttachment,
				storage: {} as StorageService,
			}),
		};
		await repos.accountConfig.create({
			accountConfigId: OWNER,
			userId: "recorded-type",
		});
		accountId = await savedAccount(store.db, undefined, OWNER);
		const part = {
			parentPartPath: null,
			mediaType: "TEXT",
			transferEncoding: "7BIT",
			sizeOctets: 4,
			isMultipart: false,
			parameters: [],
		} satisfies Partial<BodyPartUpsertInput>;
		await repos.message.saveSighted({
			message: {
				messageId: MESSAGE,
				mailboxId: await savedFolder(store.db),
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 10,
				internalDate: 0,
			},
			claim: { kind: "Create" },
			envelope: { dateValue: 0, dateRaw: "" },
			references: [],
			addresses: [],
			bodyParts: [
				{ ...part, partPath: "1", mediaSubtype: "plain" },
				{ ...part, partPath: "2", mediaSubtype: "html" },
			],
		});
		const draft = await repos.outboxMessage.create({
			accountId,
			accountConfigId: OWNER,
			fromAddress: "person@example.com",
			toAddresses: ["them@example.com"],
			messageIdValue: "<draft@example.com>",
			status: OutboxMessageStatus.draft,
		});
		draftId = draft.outboxMessageId;
		await repos.outboxAttachment.reserve(
			{
				outboxAttachmentId: FILE,
				outboxMessageId: draftId,
				accountId,
				accountConfigId: OWNER,
				filename: "drawing.svg",
				contentType: "image/svg+xml",
				sizeBytes: 4,
				storageKey: fileKey(FILE),
				reservationExpiresAt: 9_999_999_999,
			},
			{ maxTotalBytes: 10, maxCount: 1, nowSeconds: 0 },
		);
	});
	after(() => store.close());

	const partKey = (partPath: string) =>
		buildBodyPartKey(OWNER, accountId, MESSAGE, partPath);
	const fileKey = (file: string) =>
		buildOutboxAttachmentKey(OWNER, accountId, draftId, file);

	it("is the type of that part of the mail", async () => {
		assert.equal(await recordedType(records, partKey("1")), "TEXT/plain");
		assert.equal(await recordedType(records, partKey("2")), "TEXT/html");
	});

	it("is the type of that file of a draft", async () => {
		assert.equal(await recordedType(records, fileKey(FILE)), "image/svg+xml");
	});

	it("is unknown for a file that no record has", async () => {
		for (const key of [partKey("3"), fileKey("file2"), "elsewhere"])
			assert.equal(await recordedType(records, key), undefined);
	});
});
