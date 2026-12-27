import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	messageAtUid,
	openStore,
	seedAccount,
	seedMailbox,
	storeBody,
	syncFolder,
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

/** A mail with its text twice, the way most senders write it. */
const twoTexts = (plain: string, html: string) => ({
	mail: eml(
		{ "Content-Type": 'multipart/alternative; boundary="b"' },
		[
			"--b",
			"Content-Type: text/plain; charset=utf-8",
			"",
			plain,
			"--b",
			"Content-Type: text/html; charset=utf-8",
			"",
			html,
			"--b--",
			"",
		].join("\r\n"),
	),
	bodyStructure: {
		type: "multipart/alternative",
		childNodes: [
			{ part: "1", type: "text/plain", size: plain.length },
			{ part: "2", type: "text/html", size: html.length },
		],
	},
});

const mailIn = async (
	t: TestContext,
	mail = htmlMail,
	bodyStructure?: ReturnType<typeof twoTexts>["bodyStructure"],
) => {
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
	const uid = imap.deliver("INBOX", mail, { bodyStructure });
	await syncFolder(store, account, folders.INBOX, imap);
	const { messageId } = await messageAtUid(store, folders.INBOX, uid);
	const storage = store.storage();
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
			{
				get: async () => ({ value: { state: "None" }, source: "Config" }),
				put: async () => {},
				delete: async () => {},
			},
			[{ name: "Inline", thresholds: { state: "Unset" } }],
			async () => [],
		),
		repositories: store,
		storage,
	});
	const call = async (
		method: "GET" | "POST",
		path: string,
		body?: unknown,
		config = testApiConfig(),
	) => {
		const response = await api.handleFetch(
			new Request(`https://reader.test/messages/${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			{
				config,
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
		land: () => storeBody(store, storage, account, messageId, mail),
		linkIn: (list: string) =>
			`https://reader.test/mail/${list}/${threadId}/${messageId}`,
	};
};

describe("GET /messages/{messageId}/text", () => {
	it("gives the text of a mail with only HTML, and a link that names no folder it is in", async (t) => {
		const { folders, messageId, call, land, linkIn } = await mailIn(t);
		await land();
		const link = linkIn("inbox");

		assert.deepEqual(await call("GET", `${messageId}/text`), {
			status: 200,
			body: { messageId, link, source: "Html", text: "Hello\nthere" },
		});
		assert.equal((await call("GET", messageId)).body.message.link, link);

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
					messages: [{ messageId, mailboxId: folders.INBOX.mailboxId, link }],
				},
			},
		);
	});

	it("links a mail in Trash there, and names no folder of origin for one that is erased", async (t) => {
		const { folders, messageId, call, land, linkIn } = await mailIn(t);
		await land();
		const link = linkIn(folders.Trash.mailboxId);

		assert.deepEqual(
			(await call("POST", "delete", { messageIds: [messageId] })).body.messages,
			[{ messageId, mailboxId: folders.INBOX.mailboxId, link }],
		);
		assert.equal((await call("GET", `${messageId}/text`)).body.link, link);

		const erasable = await mailIn(t);
		const erased = await erasable.call("POST", "delete", {
			messageIds: [erasable.messageId],
			permanent: true,
		});
		assert.deepEqual(erased.body, { successCount: 1, failureCount: 0 });
	});

	for (const [name, plain, html, expected] of [
		[
			"gives the plain text as it was written",
			"  indented",
			"<p>other</p>",
			{ source: "Plain", text: "  indented" },
		],
		[
			"reads the HTML when the plain text is blank",
			" ",
			"<p>Hello</p>",
			{ source: "Html", text: "Hello" },
		],
		[
			"says there is no text when neither part has any",
			"",
			'<img src="cid:one">',
			{ source: "None", text: "" },
		],
	] as const) {
		it(name, async (t) => {
			const { mail, bodyStructure } = twoTexts(plain, html);
			const { messageId, call, land } = await mailIn(t, mail, bodyStructure);
			await land();

			const { source, text } = (await call("GET", `${messageId}/text`)).body;

			assert.deepEqual({ source, text }, expected);
		});
	}

	it("refuses only the mail that needs more memory than the server has for it", async (t) => {
		const config = testApiConfig({ textMemoryBytes: 1024 * 1024 });
		const picture = `<img src="data:image/png;base64,${"A".repeat(2_000_000)}">`;
		const words = "<p>word</p>".repeat(18_000);
		const answers = [];
		for (const html of [`<p>Hi</p>${picture}`, words, words + picture]) {
			const { messageId, call, land } = await mailIn(
				t,
				eml({ "Content-Type": "text/html; charset=utf-8" }, html),
			);
			await land();
			answers.push(await call("GET", `${messageId}/text`, undefined, config));
		}

		const [read, ...refused] = answers;
		assert.equal(read.body.text, "Hi");
		for (const { status, body } of refused) {
			assert.equal(status, 422);
			assert.match(body.message, /too large for this server/);
		}
	});

	it("gives a link to a picture by its words, and a web link whole", async (t) => {
		const address = `data:image/png;base64,${"A".repeat(1000)}`;
		const web = `https://example.com/?src=${address}`;
		const { messageId, call, land } = await mailIn(
			t,
			eml(
				{ "Content-Type": "text/html; charset=utf-8" },
				`<a href="${address}"><img alt="Map" src="${address}"></a> <a href="${web}">Page</a>`,
			),
		);
		await land();

		const { body } = await call("GET", `${messageId}/text`);

		assert.equal(body.text, `Map Page [${web}]`);
	});

	it("counts what a character takes in the answer", async (t) => {
		const config = testApiConfig({ textMemoryBytes: 1024 * 1024 });
		for (const [type, size] of [
			["text/plain", 200_000],
			["text/html", 100_000],
		] as const) {
			const statuses = [];
			for (const character of ["a", '"']) {
				const { messageId, call, land } = await mailIn(
					t,
					eml({ "Content-Type": type }, character.repeat(size)),
				);
				await land();
				const { status } = await call(
					"GET",
					`${messageId}/text`,
					undefined,
					config,
				);
				statuses.push(status);
			}
			assert.deepEqual(statuses, [200, 422], type);
		}
	});

	it("gives the text without a link while the mail is in no conversation", async (t) => {
		const { store, account, messageId, call, land } = await mailIn(t);
		await land();
		const row = await store.threadMessage.getByMessageId(
			account.accountConfigId,
			messageId,
		);
		await store.threadMessage.delete(
			account.accountConfigId,
			row.threadMessageId,
		);

		assert.deepEqual((await call("GET", `${messageId}/text`)).body, {
			messageId,
			source: "Html",
			text: "Hello\nthere",
		});
	});

	it("says the text is not here yet while the folder is being read again", async (t) => {
		const { store, account, folders, messageId, call } = await mailIn(t);
		await store.mailbox.update(account.accountId, folders.INBOX.mailboxId, {
			cursorState: "rebuilding",
		});

		const answer = await call("GET", `${messageId}/text`);

		assert.equal(answer.status, 409);
		assert.equal(answer.body.code, "message_text_pending");
	});

	it("fetches a stored mail that went missing again, until the worker has given up on it", async (t) => {
		const { storage, queue, account, messageId, call, land } = await mailIn(t);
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
