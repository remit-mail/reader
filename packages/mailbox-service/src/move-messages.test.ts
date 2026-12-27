import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import { moveMessagesTo } from "./move-messages.js";
import {
	listedMail,
	moverFor,
	openStore,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "./test-helpers/test-store.js";

let store: Store;

beforeEach(async () => {
	store = await openStore();
});

afterEach(() => store.close());

const depsOf = (current: Store, queue = recordingQueue()) => ({
	...current,
	moveMails: moverFor(current, queue),
});

describe("moveMessagesTo a label", () => {
	const seedLabelInTwoAccounts = async () => {
		const first = await seedAccount(store);
		const second = await store.account.create({
			accountConfigId: first.accountConfigId,
			username: "me-too@example.com",
			email: "me-too@example.com",
			authType: AccountAuthType.Password,
			passwordHash: '{"ciphertext":"x"}',
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
		const label = await store.label.create({
			accountConfigId: first.accountConfigId,
			name: "Promotions",
		});
		const folders = new Map<string, string>();
		const inboxes = new Map<string, string>();
		const messages: string[] = [];
		for (const account of [first, second]) {
			const inbox = await seedMailbox(store, account, "INBOX");
			const labelFolder = await seedMailbox(store, account, "remit/Promotions");
			await store.labelMailbox.put({
				labelId: label.labelId,
				accountId: account.accountId,
				mailboxId: labelFolder.mailboxId,
			});
			const { message } = await seedMessage(store, account, inbox, 1);
			folders.set(message.messageId, labelFolder.mailboxId);
			inboxes.set(message.messageId, inbox.mailboxId);
			messages.push(message.messageId);
		}
		return { first, label, folders, inboxes, messages };
	};

	it("files each account's messages into that account's label folder, without one that is gone", async () => {
		const { first, label, folders, messages } = await seedLabelInTwoAccounts();

		const moved = await moveMessagesTo(
			depsOf(store),
			first.accountConfigId,
			["msg-gone", ...messages],
			{ labelId: label.labelId },
		);

		assert.ok(moved.ok);
		assert.deepEqual(
			moved.value
				.flatMap((group) => group.moved.map((m) => m.messageId))
				.sort(),
			messages.toSorted(),
		);
		for (const messageId of messages) {
			const row = await listedMail(store, messageId);
			assert.equal(row.mailboxId, folders.get(messageId));
			const labels = await store.messageLabel.listByMessageId(messageId);
			assert.deepEqual(
				labels.map((applied) => applied.labelId),
				[label.labelId],
			);
		}
	});

	it("throws when the queue refuses, and the same call again moves the rest", async () => {
		const { first, label, folders, inboxes, messages } =
			await seedLabelInTwoAccounts();
		const queue = recordingQueue();
		queue.answer(async () => {
			if (queue.sent.length > 1) throw new Error("the queue is down");
		});
		const move = (deps: ReturnType<typeof depsOf>) =>
			moveMessagesTo(deps, first.accountConfigId, messages, {
				labelId: label.labelId,
			});
		const listed = () =>
			Promise.all(
				messages.map(async (id) => (await listedMail(store, id)).mailboxId),
			);

		await assert.rejects(move(depsOf(store, queue)), /the queue is down/);

		const left = (await listed()).filter((mailboxId) =>
			[...inboxes.values()].includes(mailboxId),
		);
		assert.equal(left.length, 1);
		assert.ok((await move(depsOf(store))).ok);
		assert.deepEqual(await listed(), [...folders.values()]);
	});
});
