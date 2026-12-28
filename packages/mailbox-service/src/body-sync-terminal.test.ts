import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import type { StorageService } from "@remit/storage-service";
import {
	isMessageBodySyncBroken,
	resolveExhaustedBodySyncFailures,
} from "./body-sync-terminal.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	messageAtUid,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	settleMove,
	silentLog,
	syncFolder,
} from "./test-helpers/test-store.js";

let store: Store;
let storage: StorageService;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;

beforeEach(async () => {
	store = await openStore();
	storage = store.storage();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	imap.addFolder("INBOX");
});

afterEach(() => store.close());

const arrive = async (subject: string) => {
	const uid = imap.deliver("INBOX", eml({ Subject: subject }));
	await syncFolder(store, account, inbox, imap);
	return { uid, messageId: (await messageAtUid(store, inbox, uid)).messageId };
};

const resolve = (failedMessageIds: string[], connection = imap.connection()) =>
	resolveExhaustedBodySyncFailures(
		{
			messageService: store.message,
			storageService: storage,
			log: silentLog,
		},
		{
			accountId: account.accountId,
			accountConfigId: account.accountConfigId,
			mailboxId: inbox.mailboxId,
			mailboxPath: "INBOX",
			failedMessageIds,
			getConnection: async () => connection,
		},
	);

const isBroken = (messageId: string) =>
	isMessageBodySyncBroken(
		storage,
		account.accountConfigId,
		account.accountId,
		messageId,
	);

describe("a body sync that exhausted its retries", () => {
	it("gives the id of a message that left the folder, and does not mark it as broken", async () => {
		const { uid, messageId } = await arrive("gone");
		imap.expunge("INBOX", uid);

		const result = await resolve([messageId]);

		assert.deepEqual(result, {
			departedMessageIds: [messageId],
			brokenMessageIds: [],
		});
		assert.equal(await isBroken(messageId), false);
	});

	it("marks a message the server still holds as broken and keeps its row", async () => {
		const { messageId } = await arrive("broken");

		const result = await resolve([messageId]);

		assert.deepEqual(result.brokenMessageIds, [messageId]);
		assert.ok(await store.message.get(messageId));
		assert.equal(await isBroken(messageId), true);
	});

	it("does not read a dropped FETCH row as absence", async () => {
		const first = await arrive("first");
		const second = await arrive("second");
		const connection = imap.connection();
		const fetch = connection.fetchMessages;
		connection.fetchMessages = async (uids) =>
			uids.includes(second.uid) ? [] : fetch(uids);

		const result = await resolve(
			[first.messageId, second.messageId],
			connection,
		);

		assert.deepEqual(result.departedMessageIds, []);
		assert.deepEqual(
			new Set(result.brokenMessageIds),
			new Set([first.messageId, second.messageId]),
		);
		assert.ok(await store.message.get(second.messageId));
	});

	it("does not mark a mail that moved away, when its new UID is another mail's here", async () => {
		const { messageId } = await arrive("moved");
		const neighbour = await arrive("neighbour");
		const travel = await seedMailbox(store, account, "Travel");
		await store.message.listIn(messageId, inbox.mailboxId, travel.mailboxId);
		await settleMove(store, messageId, neighbour.uid);

		const result = await resolve([messageId]);

		assert.deepEqual(result, {
			departedMessageIds: [],
			brokenMessageIds: [],
		});
		assert.equal(await isBroken(messageId), false);
	});

	it("never opens a connection when nothing failed", async () => {
		const result = await resolveExhaustedBodySyncFailures(
			{
				messageService: store.message,
				storageService: storage,
				log: silentLog,
			},
			{
				accountId: account.accountId,
				accountConfigId: account.accountConfigId,
				mailboxId: inbox.mailboxId,
				mailboxPath: "INBOX",
				failedMessageIds: [],
				getConnection: async () => assert.fail("no connection is needed"),
			},
		);

		assert.deepEqual(result, {
			departedMessageIds: [],
			brokenMessageIds: [],
		});
	});
});
