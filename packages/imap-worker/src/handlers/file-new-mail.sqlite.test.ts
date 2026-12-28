import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { FilterTestItem, MailboxItem } from "@remit/data-ports";
import { FilterScope } from "@remit/domain-enums";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import { openStore, type World } from "../test-helpers/test-world.js";
import { syncMessageBody } from "./sync-message-body.js";

let store: Awaited<ReturnType<typeof openStore>>;
before(async () => {
	store = await openStore();
});
after(() => store.close());

const fromFriend: FilterTestItem = {
	test: "header",
	match: "Contains",
	header: "From",
	key: "friend@example.com",
};
const onList: FilterTestItem = {
	test: "header",
	match: "Is",
	header: "ListId",
	key: "weekly.example.com",
};
const inText: FilterTestItem = { test: "hasWords", words: ["itinerary"] };

/** A filter that files into Travel, and one on the text that only labels. */
const setup = async (test: FilterTestItem) => {
	const w = await store.world();
	const { accountConfigId } = w.account;
	const inbox = await w.folder("INBOX");
	const travel = await w.folder("Travel");
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Trips",
	});
	const rule = (name: string, of: FilterTestItem) => ({
		accountConfigId,
		name,
		scope: FilterScope.Standing,
		rule: { version: 1 as const, test: of },
	});
	await w.client.filter.create({
		...rule("Files", test),
		actionMailboxId: travel.mailboxId,
	});
	await w.client.filter.create({
		...rule("Labels", inText),
		actionLabelId: labelId,
	});

	const deliver = async (path = "INBOX") => {
		const uid = w.imap.deliver(
			path,
			eml(
				{
					"Message-ID": "<trip@example.com>",
					From: "Friend <friend@example.com>",
					Date: new Date().toUTCString(),
					Subject: "Spring",
					"List-Id": "Weekly news <weekly.example.com>",
				},
				"The itinerary is ready.",
			),
			{ internalDate: new Date() },
		);
		return uid;
	};
	const listed = async ({ mailboxId }: MailboxItem) =>
		(await w.client.message.placesIn(accountConfigId, mailboxId)).map(
			({ messageId }) => messageId,
		);
	/** Takes the text jobs out of the queue and runs them. */
	const runTexts = async () => {
		const isText = ({ body }: { body: Record<string, unknown> }) =>
			body.type === "SYNC_MESSAGE_BODY";
		const jobs = w.queue.sent.filter(isText);
		const rest = w.queue.sent.filter((sent) => !isText(sent));
		w.queue.sent.splice(0, w.queue.sent.length, ...rest);
		for (const { body } of jobs) {
			await syncMessageBody(body as never, w.ctx(), 1);
		}
	};
	const labelsOf = async (messageId: string) =>
		(await w.client.messageLabel.listByMessageId(messageId)).map(
			(row) => row.labelId,
		);
	return { w, inbox, travel, labelId, deliver, listed, runTexts, labelsOf };
};

const moves = (w: World) =>
	w.queued().filter(({ type }) => type === "MOVE_MAIL").length;

describe("a round that lists new mail", () => {
	for (const [by, test] of [
		["sender", fromFriend],
		["mailing list", onList],
	] as const) {
		it(`files it by its ${by}, so the inbox never lists it`, async () => {
			const s = await setup(test);
			await s.deliver();

			await s.w.sync(s.inbox.mailboxId);

			assert.deepEqual(await s.listed(s.inbox), []);
			assert.equal((await s.listed(s.travel)).length, 1);
			assert.equal(moves(s.w), 1);
			assert.deepEqual(s.w.imap.commands("BODY"), []);
		});
	}

	it("leaves mail in another folder, and mail from before the filter", async () => {
		const s = await setup(fromFriend);
		const receipts = await s.w.folder("Receipts");
		await s.deliver("Receipts");
		await s.w.message(s.inbox, { internalDate: new Date("2023-11-14") });

		await s.w.sync(receipts.mailboxId);

		assert.equal((await s.listed(receipts)).length, 1);
		assert.equal((await s.listed(s.inbox)).length, 1);
		assert.equal(moves(s.w), 0);
	});

	it("leaves the filing to the text when the queue refuses the move", async () => {
		const s = await setup(fromFriend);
		await s.deliver();
		s.w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));
		await assert.rejects(s.w.sync(s.inbox.mailboxId), /ECONNREFUSED/);
		assert.equal((await s.listed(s.inbox)).length, 1);

		s.w.refuseSends(undefined);
		s.w.queue.sent.length = 0;
		await s.w.sync(s.inbox.mailboxId);
		await s.runTexts();

		assert.deepEqual(await s.listed(s.inbox), []);
		assert.equal((await s.listed(s.travel)).length, 1);
		assert.equal(moves(s.w), 1);
	});
});

describe("the text of a mail that the round has filed", () => {
	const filed = async (test: FilterTestItem = fromFriend) => {
		const s = await setup(test);
		await s.deliver();
		await s.w.sync(s.inbox.mailboxId);
		const [messageId] = await s.listed(s.travel);
		assert.ok(messageId);
		return { ...s, messageId };
	};
	const hasText = async (w: World, messageId: string) =>
		(await w.row(messageId))?.bodyStorageKey !== undefined;

	it("brings its labels and no second move, before the server moved it", async () => {
		const s = await filed();

		await s.runTexts();

		assert.ok(await hasText(s.w, s.messageId));
		assert.deepEqual(await s.labelsOf(s.messageId), [s.labelId]);
		assert.deepEqual(await s.listed(s.travel), [s.messageId]);
		assert.equal(moves(s.w), 1);
	});

	it("brings them from the new folder too, and counts as screened by the filter", async () => {
		const s = await filed();
		await s.w.runChanges();
		await s.runTexts();
		assert.equal(await hasText(s.w, s.messageId), false);
		await s.w.syncQueued();

		await s.runTexts();

		assert.ok(await hasText(s.w, s.messageId));
		assert.deepEqual(await s.labelsOf(s.messageId), [s.labelId]);
		assert.deepEqual(await s.listed(s.travel), [s.messageId]);
		assert.equal(moves(s.w), 0);
		const verdict = (await s.w.row(s.messageId))?.spamVerdict;
		assert.equal(verdict?.state, "ScreenedOut");
	});

	for (const [when, isMoved] of [
		["before the server moved it", false],
		["after the server moved it", true],
	] as const) {
		it(`leaves it where the person put it back, ${when}`, async () => {
			const s = await filed();
			if (isMoved) await s.w.runChanges();
			await s.w.client.moveMails(s.w.account.accountId, [s.messageId], {
				to: s.inbox.mailboxId,
			});
			await s.w.runChanges();
			await s.w.syncQueued();

			await s.runTexts();

			assert.ok(await hasText(s.w, s.messageId));
			assert.deepEqual(await s.labelsOf(s.messageId), [s.labelId]);
			assert.deepEqual(await s.listed(s.inbox), [s.messageId]);
			assert.equal(moves(s.w), 0);
		});
	}
});
