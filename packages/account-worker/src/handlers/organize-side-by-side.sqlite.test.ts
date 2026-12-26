import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import {
	applyOrganize,
	buildOrganizeMoveService,
	type OrganizePredicate,
} from "@remit/backend/organize";
import { filterRuleFromClauses } from "@remit/data-ports";
import {
	openStore,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";

const MAILS = Array.from({ length: 100 }, (_, index) => `mail-${index}`);
const REFUSED = "mail-41";

const stores: Store[] = [];
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())));

/** 100 mails to label and move, where the queue refuses the push of one. */
const arrange = async () => {
	const store = await openStore();
	stores.push(store);
	const account = await seedAccount(store, { accountConfigId: "cfg-1" });
	const source = await seedMailbox(store, account, "INBOX");
	const target = await seedMailbox(store, account, "Receipts");
	for (const [index, messageId] of MAILS.entries()) {
		await seedMessage(store, account, source, index + 1, {
			message: { messageId },
		});
	}
	const queue = recordingQueue();
	const sendBatch: typeof queue.sendBatch = async (messages) => {
		const isRefused = (message: unknown) =>
			JSON.stringify(message).includes(`"${REFUSED}"`);
		await queue.sendBatch(messages.filter((message) => !isRefused(message)));
		return {
			refused: new Set(
				messages.flatMap((message, at) => (isRefused(message) ? [at] : [])),
			),
		};
	};
	const client = {
		...store,
		queues: { messageManagement: { ...queue, sendBatch } },
	} as unknown as RemitClient<"messageManagement">;
	const predicate: OrganizePredicate = {
		rule: filterRuleFromClauses({ matchOperator: "And", literalClauses: [] }),
		actionLabelId: "label-1",
		actionMailboxId: target.mailboxId,
	};
	const apply = (messageIds: string[]) =>
		applyOrganize(
			{ client, moveService: buildOrganizeMoveService(client) },
			account.accountConfigId,
			messageIds,
			predicate,
		);
	const stored = async () => {
		const placed = [];
		for (const messageId of MAILS) {
			const row = await store.message.get(messageId);
			const listing = await store.threadMessage.getByMessageId(
				account.accountConfigId,
				messageId,
			);
			placed.push({
				messageId,
				moved: row.mailboxId === target.mailboxId,
				listed: listing.mailboxId === target.mailboxId,
				status: row.status,
				uid: row.originalUid,
				marker: (await store.placementMove.find(messageId))?.state,
				labels: (await store.messageLabel.listByMessageId(messageId)).length,
			});
		}
		return { placed, pushed: queue.sent.map(({ body }) => body.messageId) };
	};
	return { apply, stored };
};

it("leaves 100 mails as one by one does, and goes on past one that fails", async () => {
	const together = await arrange();
	const oneByOne = await arrange();

	const result = await together.apply(MAILS);
	for (const messageId of MAILS) await oneByOne.apply([messageId]);

	assert.deepEqual(result, {
		applied: 99,
		failed: 1,
		failures: ["The queue refused the push of a placement move"],
	});
	const left = await together.stored();
	const expected = await oneByOne.stored();
	assert.deepEqual(left.placed, expected.placed);
	assert.deepEqual(left.pushed.toSorted(), expected.pushed.toSorted());
	assert.equal(left.pushed.length, 99);
	// The label goes before the move: a second run doesn't find a moved mail.
	const refused = left.placed.find(({ messageId }) => messageId === REFUSED);
	assert.equal(refused?.moved, true);
	assert.equal(refused?.labels, 1);
});
