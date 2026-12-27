import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { AccountService, MessageCategory } from "@remit/domain-enums";
import {
	BodySyncService,
	type ConnectionScope,
	MailConnectionError,
	SyncWarningService,
} from "@remit/mailbox-service";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import {
	arriveAt,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
	silentLog,
	spamConfigFor,
	storeBody,
} from "@remit/mailbox-service/test-helpers/test-store";
import type { StorageService } from "@remit/storage-service";
import { FILE_PART_BYTES } from "./attachment-tools.js";
import { MCP_READ_SCOPE } from "./auth/scopes.js";
import type { McpDeps } from "./deps.js";
import { createMcpHandler } from "./server.js";
import { callTool } from "./test-call-tool.js";
import { ruleDeps, testClient } from "./test-rule-deps.js";

const USER_ID = "mcp-finder";
const accountConfigId = deriveAccountConfigId(USER_ID);

let store: Store;
let storage: StorageService;
let deps: McpDeps;
let work: AccountItem;
let home: AccountItem;
let workInbox: MailboxItem;
let workTrash: MailboxItem;
let imap: FakeImapServer;
let mailServer: ConnectionScope;

const anotherAccount = (
	email: string,
	syncedServices = work.syncedServices,
) => {
	const { accountId: _, ...settings } = work;
	return store.account.create({
		...settings,
		username: email,
		email,
		syncedServices,
	});
};

before(async () => {
	store = await openStore();
	storage = store.storage();
	const stored = testClient(
		store,
		recordingQueue(),
		storage,
		new BodySyncService(
			store.message,
			storage,
			store.threadMessage,
			store.address,
			store.mailboxSpecialUse,
			store.envelope,
			new SyncWarningService(store.syncWarning),
			spamConfigFor(store),
			Number.POSITIVE_INFINITY,
			silentLog,
		),
		{ requestBodySync: async () => {} },
	);
	const client = Object.assign(stored, {
		createConnectionScope: async () => mailServer,
	});
	deps = {
		apiConfig: {
			publicOrigin: "https://reader.test",
			contentDeliveryDomain: "content.reader.test",
			auth: { mode: "GatewayAuthorizer" },
			textMemoryBytes: 64 * 1024 * 1024,
		} as never,
		logger: silentLog,
		...ruleDeps(client),
	};
	work = await seedAccount(store, {
		accountConfigId,
		username: "work@example.com",
		email: "work@example.com",
	});
	home = await anotherAccount("home@example.com");
	workInbox = await seedMailbox(store, work, "INBOX");
	workTrash = await seedMailbox(store, work, "Trash", { specialUse: "Trash" });
	imap = new FakeImapServer();
	imap.addFolder("INBOX");
});

after(() => store.close());

const call = (
	name: string,
	args: Record<string, unknown> = {},
	from: McpDeps = deps,
) =>
	callTool(
		createMcpHandler(
			{ userId: USER_ID, scopes: [MCP_READ_SCOPE] },
			from,
			false,
		),
		name,
		args,
	);

const answerOf = async (made: ReturnType<typeof callTool>) => {
	const result = await made;
	assert.notEqual(result.isError, true, result.content[0]?.text);
	return JSON.parse(result.content[0].text);
};

const refusalOf = async (made: ReturnType<typeof callTool>) => {
	const result = await made;
	assert.equal(result.isError, true, result.content[0]?.text);
	return result.content[0].text;
};

const arrives = async (
	raw: Buffer,
	bodyStructure?: Parameters<typeof arriveAt>[5],
) => {
	const messageId = await arriveAt(
		store,
		imap,
		work,
		workInbox,
		raw,
		bodyStructure,
	);
	await storeBody(store, storage, work, messageId, raw);
	return messageId;
};

const file = (part: string, type: string, filename: string, size = 10) => ({
	part,
	type,
	size,
	disposition: "attachment",
	dispositionParameters: { filename },
});

describe("finding mail over all accounts", () => {
	let unreadAtWork: string;
	let unreadAtHome: string;
	let inTrash: string;

	before(async () => {
		const homeArchive = await seedMailbox(store, home, "Archive");
		const { labelId } = await store.label.create({
			accountConfigId,
			name: "Invoices",
		});
		const other = await store.label.create({ accountConfigId, name: "Trips" });
		const seed = async (
			account: AccountItem,
			mailbox: MailboxItem,
			uid: number,
			applied: string,
			isRead: boolean,
		) => {
			const { message } = await seedMessage(store, account, mailbox, uid, {
				threadMessage: { isRead, category: MessageCategory.newsletter },
			});
			await store.messageLabel.apply({
				messageId: message.messageId,
				labelId: applied,
				accountConfigId,
			});
			return message.messageId;
		};
		unreadAtWork = await seed(work, workInbox, 101, labelId, false);
		await seed(work, workInbox, 102, labelId, true);
		await seed(work, workInbox, 103, other.labelId, false);
		inTrash = await seed(work, workTrash, 104, labelId, false);
		unreadAtHome = await seed(home, homeArchive, 105, labelId, false);
	});

	it("answers what is unread with a label in one call, by the name of the label", async () => {
		const found = await answerOf(
			call("list_threads", { label: "invoices", unread: true, count: true }),
		);

		assert.equal(found.conversationCount, 2);
		assert.deepEqual(
			found.items.map((item: Record<string, unknown>) => ({
				messageId: item.messageId,
				account: item.account,
				folder: item.folder,
				link: item.link,
				labels: (item.labels as { name: string }[]).map(({ name }) => name),
			})),
			[
				{
					messageId: unreadAtHome,
					account: "home@example.com",
					folder: "Archive",
					link: `https://reader.test/mail/inbox/${unreadAtHome}/${unreadAtHome}`,
					labels: ["Invoices"],
				},
				{
					messageId: unreadAtWork,
					account: "work@example.com",
					folder: "INBOX",
					link: `https://reader.test/mail/inbox/${unreadAtWork}/${unreadAtWork}`,
					labels: ["Invoices"],
				},
			],
		);
	});

	it("gives the same number for the label itself", async () => {
		const { labels } = await answerOf(call("list_labels"));

		assert.deepEqual(
			labels.map((label: { name: string; unreadCount: number }) => [
				label.name,
				label.unreadCount,
			]),
			[
				["Invoices", 2],
				["Trips", 1],
			],
		);
	});

	it("searches without a word, by account, and reaches Trash", async () => {
		const found = await answerOf(
			call("search_threads", {
				accountId: work.accountId,
				label: "Invoices",
				category: ["newsletter"],
				unread: true,
				count: true,
			}),
		);

		assert.equal(found.conversationCount, 2);
		assert.deepEqual(
			found.items.map((item: { messageId: string; link: string }) => [
				item.messageId,
				item.link,
			]),
			[
				[
					inTrash,
					`https://reader.test/mail/${workTrash.mailboxId}/${inTrash}/${inTrash}`,
				],
				[
					unreadAtWork,
					`https://reader.test/mail/inbox/${unreadAtWork}/${unreadAtWork}`,
				],
			],
		);
	});

	it("leaves the mail of a muted account out of the app's list", async () => {
		const name = `AccountMuted#${home.accountId}`;
		await store.accountSetting.upsert({
			accountConfigId,
			name,
			value: { kind: "MutedFlag", value: { value: true, setAt: 1 } },
		});
		const { items } = await answerOf(
			call("list_threads", { label: "Invoices", unread: true }),
		);
		await store.accountSetting.delete(accountConfigId, name);

		assert.deepEqual(
			items.map(({ messageId }: { messageId: string }) => messageId),
			[unreadAtWork],
		);
	});

	it("leaves the old mail of an account that only syncs a calendar out of the app's list", async () => {
		const { accountId, accountConfigId } = await anotherAccount(
			"calendar@example.com",
			[AccountService.Calendar],
		);
		const inbox = await seedMailbox(store, { accountId }, "INBOX");
		const { message } = await seedMessage(
			store,
			{ accountConfigId },
			inbox,
			106,
		);
		const idsFrom = async (tool: string) =>
			(await answerOf(call(tool, { accountId }))).items.map(
				(item: { messageId: string }) => item.messageId,
			);

		assert.deepEqual(await idsFrom("list_threads"), []);
		assert.deepEqual(await idsFrom("search_threads"), [message.messageId]);
	});

	it("finds nothing in an account that has no folder yet", async () => {
		const empty = await anotherAccount("new@example.com");

		assert.deepEqual(
			await answerOf(
				call("search_threads", { accountId: empty.accountId, count: true }),
			),
			{ conversationCount: 0, items: [] },
		);
	});

	it("refuses a label or an account it does not know, instead of finding nothing", async () => {
		assert.match(
			await refusalOf(call("list_threads", { label: "Invoises" })),
			/No label is called “Invoises”\. The labels are: Invoices, Trips\./,
		);
		assert.match(
			await refusalOf(call("list_threads", { accountId: "nobody" })),
			/Account not found/,
		);
	});
});

describe("reading mail", () => {
	it("makes text from a mail with only HTML", async () => {
		const messageId = await arrives(
			eml(
				{ "Content-Type": "text/html; charset=utf-8" },
				"<p>Lunch at <b>noon</b>?</p>",
			),
			{ part: "1", type: "text/html", size: 30 },
		);

		const message = await answerOf(call("get_message", { messageId }));

		assert.equal(message.bodySource, "Html");
		assert.equal(message.bodyText, "Lunch at noon?");
		assert.match(message.link, new RegExp(`/${messageId}$`));
	});

	describe("a mail whose text was never fetched", () => {
		const received = async () => {
			const messageId = await arriveAt(
				store,
				imap,
				work,
				workInbox,
				eml({ "Content-Type": "text/plain" }, "See you there."),
			);
			const { labelId } = await store.label.create({
				accountConfigId,
				name: `Label of ${messageId}`,
			});
			await store.messageLabel.apply({ messageId, labelId, accountConfigId });
			return { messageId, labelId };
		};

		it("gives all but the text while the mail server can't be reached", async () => {
			mailServer = {
				getConnection: async () => {
					throw new MailConnectionError("network", "IMAP connection failed");
				},
				disconnect: async () => {},
			};
			const { messageId, labelId } = await received();

			const message = await answerOf(call("get_message", { messageId }));

			assert.equal(message.bodyAvailable, false);
			assert.match(message.bodyUnavailableReason, /^Not fetched/);
			assert.equal(message.folder, "INBOX");
			assert.equal(message.from.length, 1);
			assert.equal(message.labels[0].labelId, labelId);
			assert.match(
				await refusalOf(call("get_message", { messageId, fetchText: true })),
				/IMAP connection failed/,
			);
		});

		it("says that a mail left its folder, and still gives the rest of it", async () => {
			const { messageId } = await received();
			const { uid } = await store.message.get(messageId);
			mailServer = {
				getConnection: async () => imap.connection(),
				disconnect: async () => {},
			};
			imap.expunge("INBOX", uid);

			const message = await answerOf(
				call("get_message", { messageId, fetchText: true }),
			);

			assert.equal(message.bodyAvailable, false);
			assert.match(message.bodyUnavailableReason, /no longer in its folder/);
			assert.equal(message.folder, "INBOX");
		});

		it("fetches the text when asked, and gives the folder a filter then moved it to", async () => {
			const { messageId } = await received();
			mailServer = {
				getConnection: async () => imap.connection(),
				disconnect: async () => {
					const { mailboxId } = workTrash;
					const { status, uid } = await store.message.get(messageId);
					await store.message.transitionPlacement(
						messageId,
						{ status, mailboxId: workInbox.mailboxId, uid },
						{ mailboxId },
					);
					const row = await store.threadMessage.getByMessageId(
						accountConfigId,
						messageId,
					);
					await store.threadMessage.update(
						accountConfigId,
						row.threadMessageId,
						{ mailboxId },
						{ composites: row },
					);
				},
			};

			const message = await answerOf(
				call("get_message", { messageId, fetchText: true }),
			);

			assert.equal(message.bodyText.trim(), "See you there.");
			assert.equal(message.mailboxId, workTrash.mailboxId);
			assert.equal(message.folder, "Trash");
			assert.ok(message.link.includes(`/mail/${workTrash.mailboxId}/`));
		});
	});

	it("gives the source of a mail with its link", async () => {
		const raw = eml({ "Content-Type": "text/plain" }, "As it was sent.");
		const messageId = await arrives(raw);

		const source = await answerOf(call("get_raw_message", { messageId }));

		assert.equal(source.raw, raw.toString("latin1"));
		assert.match(source.link, new RegExp(`/${messageId}$`));
	});

	it("gives a long mail in parts that join into the whole", async () => {
		const long = `${"a".repeat(19_999)}😀${"b".repeat(25_000)}`;
		const messageId = await arrives(
			eml({ "Content-Type": "text/plain; charset=utf-8" }, long),
		);

		const parts = [await answerOf(call("get_message", { messageId }))];
		while (parts.length < 5 && parts.at(-1).truncated) {
			parts.push(
				await answerOf(
					call("get_message", { messageId, offset: parts.at(-1).nextOffset }),
				),
			);
		}

		assert.equal(parts.length, 3);
		assert.equal(parts.map(({ bodyText }) => bodyText).join(""), long);
		assert.ok(parts.every(({ link }) => link.endsWith(messageId)));
	});

	it("reads a conversation with the text of each message, and says where a long one goes on", async () => {
		const threadId = "thread-with-long-mail";
		const joinsThread = async (text: string) => {
			const messageId = await arrives(
				eml({ "Content-Type": "text/plain" }, text),
			);
			const [row] = await store.threadMessage.findAllByMessageId(
				accountConfigId,
				messageId,
			);
			await store.threadMessage.rekeyThread(
				accountConfigId,
				row.threadId,
				threadId,
			);
			return messageId;
		};
		const { message: unfetched } = await seedMessage(
			store,
			work,
			workInbox,
			201,
			{ threadMessage: { threadId } },
		);
		const short = await joinsThread("Short.");
		const long = await joinsThread("c".repeat(30_000));

		const { items } = await answerOf(call("get_thread", { threadId }));
		const bodyOf = (messageId: string) =>
			items.find((item: { messageId: string }) => item.messageId === messageId);

		assert.equal(items.length, 3);
		assert.equal(bodyOf(unfetched.messageId).bodyAvailable, false);
		assert.equal(bodyOf(short).bodyText, "Short.");
		assert.equal(bodyOf(short).truncated, false);
		assert.equal(bodyOf(long).nextOffset, Math.floor(40_000 / 3));
	});
});

describe("opening an attachment", () => {
	it("quotes a text file in the characters its sender used", async () => {
		const messageId = await arrives(
			eml(
				{ "Content-Type": 'multipart/mixed; boundary="b"' },
				[
					"--b",
					"Content-Type: text/plain",
					"",
					"See the list.",
					"--b",
					"Content-Type: text/csv; charset=iso-8859-1",
					"Content-Transfer-Encoding: base64",
					'Content-Disposition: attachment; filename="prices.csv"',
					"",
					Buffer.from("café;3,50", "latin1").toString("base64"),
					"--b--",
					"",
				].join("\r\n"),
			),
			{
				type: "multipart/mixed",
				childNodes: [
					{ part: "1", type: "text/plain", size: 13 },
					{
						...file("2", "text/csv", "prices.csv"),
						parameters: { charset: "iso-8859-1" },
					},
				],
			},
		);

		const message = await answerOf(call("get_message", { messageId }));
		const [{ attachmentId, filename }] = message.attachments;
		const opened = await answerOf(
			call("get_attachment", { messageId, attachmentId }),
		);

		assert.equal(filename, "prices.csv");
		assert.equal(opened.text, "café;3,50");
		assert.equal(opened.link, message.link);
		assert.match(opened.downloadUrl, /^https:\/\/content\.reader\.test\//);
	});

	it("gives a large file in parts whose base64 joins into the whole", async () => {
		const content = Buffer.alloc(FILE_PART_BYTES + 10, 0xff);
		const messageId = await arrives(
			eml(
				{ "Content-Type": 'multipart/mixed; boundary="b"' },
				[
					"--b",
					"Content-Type: application/zip",
					"Content-Transfer-Encoding: base64",
					'Content-Disposition: attachment; filename="photos.zip"',
					"",
					content.toString("base64"),
					"--b--",
					"",
				].join("\r\n"),
			),
			{
				type: "multipart/mixed",
				childNodes: [file("1", "application/zip", "photos.zip")],
			},
		);
		const part = async (offset?: number) => {
			const { content: blocks } = await call("get_attachment", {
				messageId,
				attachmentId: "1",
				offset,
			});
			const [text, { resource }] = blocks as unknown as [
				{ text: string },
				{ resource: { blob: string } },
			];
			return { ...JSON.parse(text.text), blob: resource.blob };
		};

		const first = await part();
		const second = await part(first.nextOffset);

		assert.equal(first.sizeBytes, content.byteLength);
		assert.equal(first.truncated, true);
		assert.equal(second.truncated, false);
		assert.ok(Buffer.from(first.blob + second.blob, "base64").equals(content));
	});

	const FORWARDED = {
		From: "Carol <carol@example.com>",
		To: "dana@example.com",
		Subject: "=?utf-8?Q?Caf=C3=A9?=",
		Date: "Mon, 02 Feb 2026 10:00:00 +0000",
	};

	/** A mail with a message forwarded in it, which carries `menu.txt`. */
	const forwards = (
		headers: Record<string, string>,
		menu = "Soup",
	): Promise<string> => {
		const forwarded = eml(
			{ ...headers, "Content-Type": 'multipart/mixed; boundary="i"' },
			[
				"--i",
				"Content-Type: text/plain",
				"",
				"The menu is attached.",
				"--i",
				"Content-Type: text/plain",
				'Content-Disposition: attachment; filename="menu.txt"',
				"",
				menu,
				"--i--",
				"",
			].join("\r\n"),
		);
		return arrives(
			eml(
				{ "Content-Type": 'multipart/mixed; boundary="b"' },
				[
					"--b",
					"Content-Type: text/plain",
					"",
					"Look at this.",
					"--b",
					"Content-Type: message/rfc822",
					"",
					forwarded.toString(),
					"--b--",
					"",
				].join("\r\n"),
			),
			{
				type: "multipart/mixed",
				childNodes: [
					{ part: "1", type: "text/plain", size: 13 },
					{
						part: "2",
						type: "message/rfc822",
						size: forwarded.length,
						childNodes: [
							{
								part: "2",
								type: "multipart/mixed",
								childNodes: [
									{ part: "2.1", type: "text/plain", size: 21 },
									file("2.2", "text/plain", "menu.txt", menu.length),
								],
							},
						],
					},
				],
			},
		);
	};

	const openForwarded = async (messageId: string, from = deps) => {
		const { attachments } = await answerOf(
			call("get_message", { messageId }, from),
		);
		assert.equal(attachments.length, 1);
		const { attachmentId } = attachments[0];
		return answerOf(call("get_attachment", { messageId, attachmentId }, from));
	};

	it("reads a forwarded message as a message, and opens the file in it", async () => {
		const messageId = await forwards(FORWARDED);

		const opened = await openForwarded(messageId);

		assert.equal(opened.headersLeftOut, undefined);
		assert.equal(opened.subject, "Café");
		assert.match(opened.from, /carol@example\.com/);
		assert.equal(opened.date, "2026-02-02T10:00:00.000Z");
		assert.equal(opened.text.trim(), "The menu is attached.");
		assert.equal(opened.attachments[0].filename, "menu.txt");
		const inner = await answerOf(
			call("get_attachment", {
				messageId,
				attachmentId: opened.attachments[0].attachmentId,
			}),
		);
		assert.equal(inner.text.trim(), "Soup");
	});

	it("says which header of a forwarded message is too long to read", async () => {
		const To = Array.from(
			{ length: 3000 },
			(_, index) => `person${index}@example.com`,
		).join(",\r\n ");

		const opened = await openForwarded(await forwards({ ...FORWARDED, To }));

		assert.deepEqual(opened.headersLeftOut, ["to"]);
		assert.equal(opened.to, undefined);
		assert.equal(opened.subject, "Café");
		assert.match(opened.from, /carol@example\.com/);
		assert.equal(opened.text.trim(), "The menu is attached.");
	});

	it("says that the headers of a forwarded message too large to read are left out", async () => {
		const messageId = await forwards(FORWARDED, "Soup ".repeat(10_000));

		const opened = await openForwarded(messageId, {
			...deps,
			apiConfig: { ...deps.apiConfig, textMemoryBytes: 64 * 1024 },
		});

		assert.ok(opened.headersLeftOut.includes("from"));
		assert.ok(opened.headersLeftOut.includes("subject"));
		assert.ok(opened.headersLeftOut.includes("date"));
		assert.equal(opened.text.trim(), "The menu is attached.");
	});

	it("opens nothing that is no attachment of a mail of the caller", async () => {
		const stranger = await seedAccount(store, {
			accountConfigId: deriveAccountConfigId("mcp-stranger"),
			username: "other@example.com",
			email: "other@example.com",
		});
		const theirs = await seedMessage(
			store,
			stranger,
			await seedMailbox(store, stranger, "INBOX"),
			1,
		);
		assert.match(
			await refusalOf(
				call("get_attachment", {
					messageId: theirs.message.messageId,
					attachmentId: "1",
				}),
			),
			/not found/i,
		);
		const messageId = await arrives(eml({}, "Only text."));
		assert.match(
			await refusalOf(call("get_attachment", { messageId, attachmentId: "1" })),
			/has no attachment 1/,
		);
	});
});
