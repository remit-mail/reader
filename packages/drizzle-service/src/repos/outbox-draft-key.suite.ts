import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { OutboxMessageStatus } from "@remit/domain-enums";
import type { RepositoryDb, SqliteStore } from "../db.js";
import { randomId } from "../id.js";
import { OutboxMessageRepo } from "./i4-outbox-message.js";
import { savedAccount } from "./test-helpers.js";

const KEY = "key-of-this-draft";

const draftOf = (accountConfigId: string, textBody: string) => ({
	accountId: `account-of-${accountConfigId}`,
	accountConfigId,
	fromAddress: "from@example.com",
	toAddresses: ["to@example.com"],
	messageIdValue: `${randomId()}@example.com`,
	textBody,
	status: OutboxMessageStatus.draft,
});

export const outboxDraftKeySuite = (
	open: () => Promise<{
		store: SqliteStore<Record<string, unknown>>;
		close: () => Promise<void>;
	}>,
): void => {
	describe("a draft that is made with a key", () => {
		let repo: OutboxMessageRepo;
		let app: RepositoryDb;
		let close: () => Promise<void>;

		before(async () => {
			const opened = await open();
			close = opened.close;
			app = opened.store.db;
			repo = new OutboxMessageRepo(
				opened.store.db,
				opened.store.batch,
				opened.store.maxBoundParameters,
				app,
			);
		});

		after(() => close());

		const savedPerson = async (): Promise<string> => {
			const person = randomId();
			await savedAccount(app, `account-of-${person}`, person);
			return person;
		};

		const all = async (accountConfigId: string) =>
			(await repo.listByAccount(`account-of-${accountConfigId}`)).items;

		test("is one draft when two creates come at the same moment", async () => {
			const person = await savedPerson();
			const answers = await Promise.all(
				["one", "two"].map((text) =>
					repo.createOnce(draftOf(person, text), KEY),
				),
			);
			const [draft, ...more] = await all(person);
			assert.ok(draft);
			assert.deepEqual(more, []);
			assert.deepEqual(answers, [draft, draft]);
		});

		test("belongs to one person", async () => {
			const [person, other] = [await savedPerson(), await savedPerson()];
			await repo.createOnce(draftOf(person, "mine"), KEY);
			const theirs = await repo.createOnce(draftOf(other, "theirs"), KEY);
			assert.equal(theirs?.textBody, "theirs");
			assert.deepEqual(await all(other), [theirs]);
		});

		test("does not come back once it is gone", async () => {
			const person = await savedPerson();
			const draft = await repo.createOnce(draftOf(person, "gone"), KEY);
			assert.ok(draft);
			await repo.delete(person, draft.outboxMessageId);
			assert.equal(await repo.createOnce(draftOf(person, "late"), KEY), null);
			assert.deepEqual(await all(person), []);
		});

		test("leaves its key free when it could not be written", async () => {
			const person = await savedPerson();
			const broken = { ...draftOf(person, "lost"), fromAddress: null as never };
			await assert.rejects(repo.createOnce(broken, KEY));
			const draft = await repo.createOnce(draftOf(person, "kept"), KEY);
			assert.equal(draft?.textBody, "kept");
		});
	});
};
