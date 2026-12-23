import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	arriveAt,
	openStore,
	seedAccount,
	seedMailbox,
	storeBody,
} from "@remit/mailbox-service/test-helpers/test-store";
import { buildMessageBodyKey } from "@remit/storage-service";
import { testApiConfig } from "../config/test-config.js";
import { serveApi } from "../serve.js";
import { createRemitClient } from "../service/create-remit-client.js";
import { buildSharedDeps } from "../service/shared-deps.js";
import { MessageBulkOperations, MessageOperations } from "./message.js";

const api = serveApi({
	handlers: { ...MessageOperations, ...MessageBulkOperations },
	publicHandlers: {},
});

const htmlMail = eml(
	{ "Content-Type": "text/html; charset=utf-8" },
	"<p>Hello<br>there</p>",
);

const htmlMailIn = async (t: TestContext) => {
	const store = await openStore();
	t.after(store.close);
	const queue = recordingQueue();
	const account = await seedAccount(store);
	const folders = {
		INBOX: await seedMailbox(store, account, "INBOX"),
		Archive: await seedMailbox(store, account, "Archive"),
		Trash: await seedMailbox(store, account, "Trash", { specialUse: "Trash" }),
	};
	const imap = new FakeImapServer();
	for (const path of Object.keys(folders)) imap.addFolder(path);
	const messageId = await arriveAt(
		store,
		imap,
		account,
		folders.INBOX,
		htmlMail,
	);
	const storage = store.storage();
	const client = createRemitClient({
		...buildSharedDeps(
			{
				sync: queue.fifo,
				accountFanout: queue,
				smtp: queue,
				messageManagement: queue,
				body: queue,
			},
			{
				get: async () => ({ value: { state: "None" }, source: "Config" }),
				put: async () => {},
				delete: async () => {},
			},
			[{ name: "Inline", thresholds: { state: "Unset" } }],
		),
		repositories: store,
		storage,
	});
	const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
		const response = await api.handleFetch(
			new Request(`https://reader.test/messages/${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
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
			},
			"text-test",
		);
		return { status: response.status, body: await response.json() };
	};
	const { threadId } = await store.threadMessage.getByMessageId(
		account.accountConfigId,
		messageId,
	);
	return {
		store,
		storage,
		queue,
		account,
		folders,
		messageId,
		call,
		land: () => storeBody(store, storage, account, messageId, htmlMail),
		linkIn: (list: string) =>
			`https://reader.test/mail/${list}/${threadId}/${messageId}`,
	};
};

describe("GET /messages/{messageId}/text", () => {
	it("gives the text of a mail with only HTML, with a link that opens it after a move and in Trash", async (t) => {
		const { store, folders, messageId, call, land, linkIn } =
			await htmlMailIn(t);
		await land();
		const inInbox = linkIn("inbox");
		const text = { messageId, source: "Html", text: "Hello\nthere" };
		const settle = async () => {
			const { status, mailboxId, uid } = await store.message.get(messageId);
			await store.message.transitionPlacement(
				messageId,
				{ status, mailboxId, uid },
				{ status: "active", syncStatus: "synced", uid: uid + 1 },
			);
		};

		assert.deepEqual(await call("GET", `${messageId}/text`), {
			status: 200,
			body: { ...text, link: inInbox },
		});
		assert.equal((await call("GET", messageId)).body.message.link, inInbox);

		assert.deepEqual(
			await call("POST", "move", {
				messageIds: [messageId],
				destinationMailboxId: folders.Archive.mailboxId,
			}),
			{
				status: 200,
				body: {
					successCount: 1,
					failureCount: 0,
					messages: [
						{ messageId, mailboxId: folders.INBOX.mailboxId, link: inInbox },
					],
				},
			},
		);
		await settle();
		assert.equal((await call("GET", `${messageId}/text`)).body.link, inInbox);

		const inTrash = linkIn(folders.Trash.mailboxId);
		assert.deepEqual(
			(await call("POST", "delete", { messageIds: [messageId] })).body.messages,
			[{ messageId, mailboxId: folders.Archive.mailboxId, link: inTrash }],
		);
		await settle();
		assert.deepEqual((await call("GET", `${messageId}/text`)).body, {
			...text,
			link: inTrash,
		});

		const erased = await call("POST", "delete", {
			messageIds: [messageId],
			permanent: true,
		});
		assert.deepEqual(erased.body, { successCount: 1, failureCount: 0 });
	});

	it("says the text is not here yet while the folder is being read again", async (t) => {
		const { store, account, folders, messageId, call } = await htmlMailIn(t);
		await store.mailbox.update(account.accountId, folders.INBOX.mailboxId, {
			cursorState: "rebuilding",
		});

		const answer = await call("GET", `${messageId}/text`);

		assert.equal(answer.status, 409);
		assert.equal(answer.body.code, "message_text_pending");
	});

	it("fetches a stored mail that went missing again, until the worker has given up on it", async (t) => {
		const { storage, queue, account, messageId, call, land } =
			await htmlMailIn(t);
		const { accountConfigId, accountId } = account;
		await land();
		await storage.deleteKeys([
			buildMessageBodyKey(accountConfigId, accountId, messageId),
		]);

		const pending = await call("GET", `${messageId}/text`);
		assert.equal(pending.status, 409);
		assert.equal(pending.body.code, "message_text_pending");
		assert.equal(queue.sent.length, 1);

		await storage.storeBodyPart({
			accountConfigId,
			accountId,
			messageId,
			partPath: ".sync-failed",
			content: Buffer.from("{}"),
			contentType: "application/json",
		});
		assert.equal((await call("GET", `${messageId}/text`)).status, 422);
		assert.equal(queue.sent.length, 1);
	});
});
