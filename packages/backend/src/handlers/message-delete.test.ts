import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { MailboxSyncStatus } from "@remit/domain-enums";
import {
	openStore,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "@remit/mailbox-service/test-helpers/test-store";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import { createRemitClient } from "../service/create-remit-client.js";
import { buildSharedDeps } from "../service/shared-deps.js";
import { MessageBulkOperations, MessageOperations } from "./message.js";

const api = serveApi({
	handlers: { ...MessageBulkOperations, ...MessageOperations },
	publicHandlers: {},
});

/**
 * A message the browser still lists in the inbox, after another mail client
 * moved it to Trash and a sync recorded that. The request carries ids alone, so
 * the stored placement is all the server has to go on.
 */
const staleInboxRow = async (t: TestContext) => {
	const store = await openStore();
	t.after(store.close);
	const queue = recordingQueue();
	const account = await seedAccount(store);
	const trash = await seedMailbox(store, account, "Trash", {
		specialUse: "Trash",
	});
	const { message: trashed } = await seedMessage(store, account, trash, 5);
	const { messageId } = trashed;

	const client = createRemitClient({
		...buildSharedDeps(
			{
				sync: queue.fifo,
				accountFanout: queue,
				smtp: queue,
				messageManagement: queue,
				body: queue,
				calendar: queue,
			},
			[{ name: "Inline", thresholds: { state: "Unset" } }],
			async () => [],
		),
		repositories: store,
		storage: store.storage(),
	});
	const send = (path: string, init?: RequestInit) =>
		api.handleFetch(
			new Request(`https://reader.test/messages/${path}`, init),
			{
				config: testApiConfig(),
				client: async () => client,
				identity: async () => ({
					kind: "user",
					accountConfigId: account.accountConfigId,
					sub: "user-1",
					email: account.email,
				}),
				operator: async () => false,
				peopleDirectory: async () => null,
				connectedApps: async () => null,
			},
			"delete-test",
		);
	const post = (path: string, body: Record<string, unknown>) =>
		send(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const open = async (id: string) => (await send(id)).json();
	const postDelete = async (body: Record<string, unknown>, query = "") => {
		const response = await post(`delete${query}`, body);
		assert.equal(response.status, 200);
		return response.json();
	};
	const postMove = (body: Record<string, unknown>) => post("move", body);
	const inbox = await seedMailbox(store, account, "INBOX");
	return {
		store,
		account,
		queue,
		messageId,
		trashed,
		inbox,
		trash,
		open,
		post,
		postDelete,
		postMove,
	};
};

/** Which of these messages the next erase takes. */
const hidden = async (
	store: Awaited<ReturnType<typeof openStore>>,
	...messageIds: string[]
): Promise<(boolean | undefined)[]> => {
	const places = await store.message.placesOf(messageIds);
	return messageIds.map(
		(id) => places.find(({ messageId }) => messageId === id)?.isHidden,
	);
};

it("a deleted message shows in Trash at once, also when it is opened", async (t) => {
	const { store, account, inbox, trash, open, postDelete } =
		await staleInboxRow(t);
	const { message, threadMessage } = await seedMessage(
		store,
		account,
		inbox,
		1,
		{ message: { bodyStorageKey: "stored" } },
	);

	const { successCount, messages } = await postDelete({
		messageIds: [message.messageId],
	});

	assert.equal(successCount, 1);
	assert.equal(messages[0].mailboxId, inbox.mailboxId);
	assert.ok(
		messages[0].link.endsWith(
			`/${trash.mailboxId}/${threadMessage.threadId}/${message.messageId}`,
		),
	);
	assert.equal(
		(await open(message.messageId)).message.mailboxId,
		trash.mailboxId,
	);
	const stored = await store.message.get(message.messageId);
	assert.equal(stored.mailboxId, inbox.mailboxId);
});

describe("POST /messages/delete on a message another client moved to Trash", () => {
	it("leaves it in Trash and counts it as not deleted", async (t) => {
		const { store, queue, messageId, trashed, postDelete } =
			await staleInboxRow(t);

		assert.deepEqual(await postDelete({ messageIds: [messageId] }), {
			successCount: 0,
			failureCount: 1,
		});

		assert.deepEqual(queue.sent, []);
		assert.deepEqual(await store.message.get(messageId), trashed);
	});

	it("erases it when the request says permanent", async (t) => {
		const { store, queue, messageId, trashed, postDelete } =
			await staleInboxRow(t);

		assert.deepEqual(
			await postDelete({ messageIds: [messageId], permanent: true }),
			{ successCount: 1, failureCount: 0 },
		);

		assert.deepEqual(
			queue.sent.map(({ body }) => [body.type, body.mailboxId]),
			[["ERASE_MAIL", trashed.mailboxId]],
		);
		assert.deepEqual(await hidden(store, messageId), [true]);
	});

	it("erases it only from the folder the request expects it in", async (t) => {
		const { store, queue, messageId, trashed, inbox, postDelete } =
			await staleInboxRow(t);
		const erase = { messageIds: [messageId], permanent: true };

		assert.deepEqual(
			await postDelete({ ...erase, expectedMailboxId: inbox.mailboxId }),
			{ successCount: 0, failureCount: 1 },
		);
		assert.deepEqual(queue.sent, []);
		assert.deepEqual(await store.message.get(messageId), trashed);

		assert.deepEqual(
			await postDelete({ ...erase, expectedMailboxId: trashed.mailboxId }),
			{ successCount: 1, failureCount: 0 },
		);
		assert.equal(queue.sent.length, 1);
	});
});

describe("POST /messages/delete with a confirmation", () => {
	it("erases only the messages that are in Trash", async (t) => {
		const { store, account, queue, messageId, inbox, postDelete } =
			await staleInboxRow(t);
		const { message: listed } = await seedMessage(store, account, inbox, 1);
		const erase = {
			messageIds: [messageId, listed.messageId],
			permanent: true,
		};

		assert.deepEqual(await postDelete(erase, "?confirmation=2"), {
			successCount: 1,
			failureCount: 1,
		});

		assert.equal(queue.sent.length, 1);
		assert.deepEqual(await hidden(store, messageId, listed.messageId), [
			true,
			false,
		]);
		assert.deepEqual(await store.message.get(listed.messageId), listed);
	});

	it("keeps to the folder the request expects as well", async (t) => {
		const { queue, messageId, inbox, postDelete } = await staleInboxRow(t);
		const erase = { messageIds: [messageId], permanent: true };
		const expected = { ...erase, expectedMailboxId: inbox.mailboxId };

		assert.deepEqual(await postDelete(expected, "?confirmation=1"), {
			successCount: 0,
			failureCount: 1,
		});
		assert.deepEqual(queue.sent, []);
	});

	for (const confirmation of ["2", "0", "", "one", "1&confirmation=1"]) {
		it(`erases nothing when one message is confirmed as "${confirmation}"`, async (t) => {
			const { store, queue, messageId, trashed, post } = await staleInboxRow(t);

			const response = await post(`delete?confirmation=${confirmation}`, {
				messageIds: [messageId],
				permanent: true,
			});

			assert.equal(response.status, 400);
			assert.equal((await response.json()).code, "invalid_request");
			assert.deepEqual(queue.sent, []);
			assert.deepEqual(await store.message.get(messageId), trashed);
		});
	}

	it("counts a message that is in the request twice once", async (t) => {
		const { queue, messageId, post } = await staleInboxRow(t);

		const response = await post("delete?confirmation=2", {
			messageIds: [messageId, messageId],
			permanent: true,
		});

		assert.equal(response.status, 400);
		assert.deepEqual(queue.sent, []);
	});
});

describe("a selection with a message that is gone", () => {
	const GONE = "0".repeat(25);

	for (const [action, path, input] of [
		["move", "move", {}],
		["move to Trash", "delete", {}],
		["permanent delete", "delete", { permanent: true }],
	] as const) {
		const selection = async (t: TestContext) => {
			const world = await staleInboxRow(t);
			const { store, account, inbox, post } = world;
			const archive = await seedMailbox(store, account, "Archive");
			const { message } = await seedMessage(store, account, inbox, 1);
			const send = (messageIds: string[]) =>
				post(path, {
					messageIds,
					...input,
					...(path === "move"
						? { destinationMailboxId: archive.mailboxId }
						: {}),
				});
			return { ...world, listed: message, send };
		};

		it(`still does the ${action} of the others`, async (t) => {
			const { store, queue, listed, send } = await selection(t);
			const before = await store.message.placesOf([listed.messageId]);

			const response = await send([GONE, listed.messageId]);

			assert.equal(response.status, 200);
			const { successCount, failureCount } = await response.json();
			assert.deepEqual([successCount, failureCount], [1, 1]);
			assert.equal(queue.sent.length, 1);
			const after = await store.message.placesOf([listed.messageId]);
			assert.notDeepEqual(after, before);
		});

		it(`says that a ${action} of only gone messages did nothing`, async (t) => {
			const { queue, send } = await selection(t);

			const response = await send([GONE]);

			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), {
				successCount: 0,
				failureCount: 1,
			});
			assert.deepEqual(queue.sent, []);
		});

		it(`refuses the whole ${action} for a message of somebody else`, async (t) => {
			const { store, queue, listed, send } = await selection(t);
			const stranger = await seedAccount(store);
			const { message: theirs } = await seedMessage(
				store,
				stranger,
				await seedMailbox(store, stranger, "INBOX"),
				1,
			);

			const response = await send([GONE, listed.messageId, theirs.messageId]);

			assert.equal(response.status, 403);
			const { message } = await response.json();
			assert.equal(message, "Message not in account config");
			assert.deepEqual(queue.sent, []);
			assert.deepEqual(await store.message.get(listed.messageId), listed);
			assert.deepEqual(await store.message.get(theirs.messageId), theirs);
		});
	}
});

describe("POST /messages/move", () => {
	it("moves only the messages that are in the folder the request expects", async (t) => {
		const { store, account, queue, messageId, trashed, inbox, postMove } =
			await staleInboxRow(t);
		const archive = await seedMailbox(store, account, "Archive");
		const { message: archived } = await seedMessage(store, account, archive, 1);
		const { message: back } = await seedMessage(store, account, inbox, 1);

		const response = await postMove({
			messageIds: [archived.messageId, messageId, back.messageId],
			destinationMailboxId: inbox.mailboxId,
			expectedMailboxId: archive.mailboxId,
		});

		const { messages, ...counts } = await response.json();
		assert.deepEqual(counts, { successCount: 2, failureCount: 1 });
		assert.deepEqual(
			new Map(
				messages.map((from: { messageId: string; mailboxId: string }) => [
					from.messageId,
					from.mailboxId,
				]),
			),
			new Map([
				[archived.messageId, archive.mailboxId],
				[back.messageId, inbox.mailboxId],
			]),
		);
		assert.deepEqual(await store.message.get(messageId), trashed);
		const [moved] = await store.message.placesOf([archived.messageId]);
		assert.equal(moved?.listedIn, inbox.mailboxId);
		assert.deepEqual(
			queue.sent.map(({ body }) => body.messageId),
			[archived.messageId],
		);
	});

	for (const syncStatus of [
		MailboxSyncStatus.pending,
		MailboxSyncStatus.deleting,
		MailboxSyncStatus.failed,
	]) {
		it(`refuses a ${syncStatus} destination and writes nothing`, async (t) => {
			const { store, account, queue, messageId, trashed, postMove } =
				await staleInboxRow(t);
			const target = await seedMailbox(store, account, "Receipts", {
				overrides: { syncStatus },
			});

			const response = await postMove({
				messageIds: [messageId],
				destinationMailboxId: target.mailboxId,
			});

			assert.equal(response.status, 422);
			assert.equal((await response.json()).code, "mailbox_not_settled");
			assert.deepEqual(queue.sent, []);
			assert.deepEqual(await store.message.get(messageId), trashed);
		});
	}
});
