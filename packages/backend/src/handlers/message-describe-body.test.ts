import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { createMockStorageService } from "@remit/storage-service";
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import { MessageOperations } from "./message.js";

const SUB = "sub-describe-body";
const accountConfigId = deriveAccountConfigId(SUB);
const accountId = "acc-1";
const messageId = "msg-1";

const part = (partPath: string, mediaSubtype: string) => ({
	bodyPartId: `part-${partPath}`,
	partPath,
	mediaType: "TEXT",
	mediaSubtype,
	sizeOctets: 10,
	isMultipart: false,
});

const message = {
	messageId,
	mailboxId: "mb-1",
	uid: 7,
	internalDate: 1,
	status: "active",
	syncStatus: "synced",
	bodyStorageKey: `s3://bucket/accounts/${accountConfigId}/${accountId}/messages/${messageId}/body.eml`,
};

type Storage = ReturnType<typeof createMockStorageService>;

const store = (storage: Storage, partPath: string, text: string) =>
	storage.storeBodyPart({
		accountConfigId,
		accountId,
		messageId,
		partPath,
		content: Buffer.from(text),
	});

/** Describe a message, and return the description with the parts it read. */
const describeWith = async (
	storage: Storage,
	bodyPart: ReturnType<typeof part>[],
	ensureBodyPartsStored: () => Promise<{ stored: number }> = async () => ({
		stored: 0,
	}),
) => {
	const reads: string[] = [];
	const cued: unknown[] = [];
	const client = {
		message: {
			get: async () => message,
			describe: async () => ({
				message: [message],
				envelope: [],
				envelopeAddress: [],
				messageFlag: [],
				bodyPart,
				messageReference: [],
			}),
		},
		messageLabel: { listByMessageId: async () => [] },
		threadMessage: { findByMessageId: async () => null },
		account: { listAllByAccountConfig: async () => [{ accountId }] },
		mailbox: { get: async () => [{ mailboxId: "mb-1", accountId }] },
		storage: {
			...storage,
			retrieveBodyPart: (...ids: Parameters<Storage["retrieveBodyPart"]>) => {
				reads.push(ids[3]);
				return storage.retrieveBodyPart(...ids);
			},
		},
		bodySync: { ensureBodyPartsStored },
		bodySyncQueue: {
			requestBodySync: async (input: unknown) => {
				cued.push(input);
			},
		},
	} as unknown as RemitClient;
	const description = await MessageOperations.MessageOperations_describeMessage(
		{ request: { params: { messageId } } } as unknown as Context,
		{
			client,
			config: testApiConfig(),
			identity: {
				kind: "user",
				accountConfigId,
				sub: SUB,
				email: "caller@example.com",
			},
		},
	);
	return { description, reads, cued };
};

describe("the text in the description of a message", () => {
	it("is the stored HTML part, read once and decoded as a browser does", async () => {
		const storage = createMockStorageService();
		await store(storage, "1", "plain");
		await store(storage, "2", "\uFEFF<p>h\u00e9 \u{1F600}</p>");

		const { description, reads } = await describeWith(storage, [
			part("1", "plain"),
			part("2", "html"),
		]);

		assert.deepEqual(description.body, {
			state: "Ready",
			partPath: "2",
			content: "<p>h\u00e9 \u{1F600}</p>",
		});
		assert.deepEqual(reads, ["2"]);
	});

	it("is ready when the part is stored but empty", async () => {
		const storage = createMockStorageService();
		await store(storage, "1", "");

		const { description } = await describeWith(storage, [part("1", "plain")]);

		assert.deepEqual(description.body, {
			state: "Ready",
			partPath: "1",
			content: "",
		});
	});

	it("is what this request stored, not what was there before it", async () => {
		const storage = createMockStorageService();
		await store(storage, "1", "old layout");

		const { description } = await describeWith(
			storage,
			[part("1", "plain")],
			async () => {
				await new Promise(setImmediate);
				await store(storage, "1", "stored now");
				return { stored: 1 };
			},
		);

		assert.deepEqual(description.body, {
			state: "Ready",
			partPath: "1",
			content: "stored now",
		});
	});

	it("is pending when storage does not hold it, and asks for nothing more", async () => {
		const { description, reads, cued } = await describeWith(
			createMockStorageService(),
			[part("1", "plain")],
		);

		assert.deepEqual(description.body, { state: "Pending", partPath: "1" });
		assert.deepEqual(reads, ["1"]);
		assert.deepEqual(cued, []);
	});

	it("is none when the message has no part to show", async () => {
		const { description, reads } = await describeWith(
			createMockStorageService(),
			[{ ...part("1", "pdf"), mediaType: "APPLICATION" }],
		);

		assert.deepEqual(description.body, { state: "None" });
		assert.deepEqual(reads, []);
	});

	it("is left out when the stored text is larger than 1 MiB", async () => {
		const storage = createMockStorageService();
		const parts = [part("1", "html")];

		await store(storage, "1", "a".repeat(1024 * 1024));
		const largest = await describeWith(storage, parts);
		assert.equal(largest.description.body?.state, "Ready");

		await store(storage, "1", "a".repeat(1024 * 1024 + 1));
		const larger = await describeWith(storage, parts);
		assert.equal("body" in larger.description, false);
		assert.equal(larger.description.bodyParts.length, 1);
	});
});
