import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import type { AccountItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { ImapFlowConnection } from "./imapflow-connection.js";
import { MailboxManagementService } from "./mailbox-management.js";
import { MailboxSyncService } from "./mailbox-sync.js";
import { nodeTransport } from "./node-transport.js";
import {
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
} from "./test-helpers/test-store.js";

/** Dovecot: a session that has a folder open counts only the mail it last saw there. */
const dovecotWith = (mails: Record<string, number>) => {
	const folders = new Map(Object.entries(mails));
	const count = (path: string) => folders.get(path) ?? 0;
	let open: { path: string; seen: number } | undefined;
	const refresh = () => {
		if (open) open.seen = count(open.path);
	};
	const client = {
		usable: true,
		list: async () =>
			[...folders.keys()].map((path) => ({
				path,
				delimiter: "/",
				flags: new Set(),
			})),
		mailbox: false as object | false,
		mailboxOpen: async (path: string) => {
			open = { path, seen: count(path) };
			client.mailbox = { path, delimiter: "/", uidValidity: 7n };
			return client.mailbox;
		},
		mailboxClose: async () => {
			open = undefined;
			client.mailbox = false;
		},
		mailboxDelete: async (path: string) => {
			folders.delete(path);
			return { path };
		},
		messageMove: async (_range: string, destination: string) => {
			if (!open) throw new Error("no folder is open");
			folders.set(destination, count(destination) + count(open.path));
			folders.set(open.path, 0);
			return { destination };
		},
		noop: async () => refresh(),
		search: async () => {
			refresh();
			return [];
		},
		status: async (path: string) => {
			const messages = open?.path === path ? open.seen : count(path);
			return {
				messages,
				unseen: messages,
				uidNext: messages + 1,
				uidValidity: 7n,
			};
		},
	};
	const connection = new ImapFlowConnection({
		host: "localhost",
		port: 143,
		user: "alice@example.com",
		credentials: { kind: "password", password: "x" },
		tls: false,
		transport: nodeTransport(),
	});
	Object.assign(connection, { client, _state: "authenticated" });
	return {
		client,
		connection,
		mails: () => Object.fromEntries(folders),
		deliver: (path: string) => folders.set(path, count(path) + 1),
	};
};

let store: Store;
let account: AccountItem;

beforeEach(async () => {
	store = await openStore();
	account = await seedAccount(store);
});

afterEach(() => store.close());

it("counts the mail that arrived in a folder while it was open (#1766)", async () => {
	const { client, connection, deliver } = dovecotWith({ INBOX: 1 });
	await connection.openBox("INBOX");
	deliver("INBOX");

	assert.equal((await client.status("INBOX")).messages, 1);
	const { messages, uidNext } = await connection.getMailboxStatus("INBOX");
	assert.deepEqual({ messages, uidNext }, { messages: 2, uidNext: 3 });
});

it("finds a mail that arrives between two syncs over one connection (#1766)", async () => {
	const { mailboxId } = await seedMailbox(store, account, "INBOX", {
		overrides: {
			messageCount: 1,
			unseenCount: 1,
			uidNext: 2,
			lastMessageSyncAt: 1,
			initialSyncCompletedAt: 1,
		},
	});
	const { connection, deliver } = dovecotWith({ INBOX: 1 });
	const sync = new MailboxSyncService(
		store.mailbox,
		store.mailboxSpecialUse,
		silentLog,
	);
	const foldersToSync = async () =>
		(await sync.syncMailboxes(account, connection, new Set()))
			.unsyncedMailboxIds;

	assert.deepEqual(await foldersToSync(), []);
	deliver("INBOX");
	assert.deepEqual(await foldersToSync(), [mailboxId]);
});

for (const { form, moveMailTo, kept } of [
	{
		form: "of an empty folder",
		moveMailTo: null,
		kept: { Old: 1, Trash: 0 },
	},
	{
		form: "that moves the mail first",
		moveMailTo: "Trash",
		kept: { Trash: 1 },
	},
]) {
	it(`keeps a mail that arrives just before a delete ${form} (#1766)`, async () => {
		const { mailboxId } = await seedMailbox(store, account, "Old", {
			overrides: { syncStatus: MailboxSyncStatus.deleting },
		});
		const { connection, deliver, mails } = dovecotWith({ Old: 0, Trash: 0 });
		await connection.openBox("Old");
		deliver("Old");

		await new MailboxManagementService(store.mailbox, silentLog).syncDelete(
			account.accountId,
			mailboxId,
			{ path: "Old", uidValidity: 7, requireEmpty: true, moveMailTo },
			async () => connection,
		);

		assert.deepEqual(mails(), kept);
	});
}
