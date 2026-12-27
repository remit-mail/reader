import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { confirmDepartures, stillHeld } from "./external-move.js";
import { eml, FakeImapServer, imapError } from "./test-helpers/fake-imap.js";
import {
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
	silentLog,
} from "./test-helpers/test-store.js";

let store: Store;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let receipts: MailboxItem;
let allMail: MailboxItem;

beforeEach(async () => {
	store = await openStore();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	receipts = await seedMailbox(store, account, "Receipts");
	allMail = await seedMailbox(store, account, "[Gmail]/All Mail", {
		specialUse: "All",
	});
	for (const path of ["INBOX", "Receipts", "[Gmail]/All Mail"]) {
		imap.addFolder(path);
	}
});

afterEach(() => store.close());

const rowsIn = async (mailbox: MailboxItem, count: number) => {
	const ids: string[] = [];
	for (let i = 0; i < count; i++) {
		const uid = imap.deliver(mailbox.fullPath, eml({}));
		ids.push(
			(await seedMessage(store, account, mailbox, uid)).message.messageId,
		);
	}
	return ids;
};

const probe = async (sightedIn: MailboxItem, messageIds: string[]) => {
	const connection = imap.connection();
	const before = imap.log.length;
	const verdicts = await confirmDepartures(
		{
			connection,
			mailboxService: store.mailbox,
			log: silentLog,
		},
		account.accountId,
		sightedIn,
		(await store.message.get(messageIds)).map((row) => ({
			...row,
			folderIsGone: false,
		})),
	);
	const asked = imap.log.slice(before);
	return {
		...verdicts,
		opened: asked.filter((line) => /^(SELECT|EXAMINE) /.test(line)),
		searched: asked.filter((line) => line.startsWith("SEARCH ")),
	};
};

describe("whether a mail left the folder its row points at", () => {
	it("asks each source folder once, about the rows' uids only", async () => {
		const ids = await rowsIn(inbox, 3);
		imap.expunge("INBOX", 2);

		const observed = await probe(receipts, ids);

		assert.deepEqual(observed.opened, ["EXAMINE INBOX"]);
		assert.equal(observed.searched.length, 1);
		const [, uids] = /"UID","([\d,]+)"/.exec(observed.searched[0]) ?? [];
		assert.deepEqual(uids?.split(",").sort(), ["1", "2", "3"]);
		assert.deepEqual([...observed.departed], [ids[1]]);
		assert.equal(observed.held.size, 2);
	});

	it("asks the folder the mail was sighted in too", async () => {
		const ids = await rowsIn(inbox, 2);
		imap.expunge("INBOX", 1);

		const observed = await probe(inbox, ids);

		assert.deepEqual([...observed.departed], [ids[0]]);
		assert.deepEqual([...observed.held], [ids[1]]);
	});

	it("decides nothing by a folder whose rows still have to be compared", async () => {
		const ids = await rowsIn(inbox, 2);
		imap.expunge("INBOX", 1);
		await store.mailbox.markCursorInvalid(
			account.accountId,
			inbox.mailboxId,
			inbox.uidValidity,
		);

		const observed = await probe(receipts, ids);

		assert.equal(observed.departed.size + observed.held.size, 0);
	});

	it("asks nothing about a row whose own move is in flight", async () => {
		const ids = await rowsIn(inbox, 1);
		await store.message.transitionPlacement(
			ids[0],
			{ status: "active" },
			{ status: "moving" },
		);

		const observed = await probe(receipts, ids);

		assert.deepEqual(observed.opened, []);
		assert.equal(observed.departed.size + observed.held.size, 0);
	});

	it("frees a row whose source copies every message, without asking it", async () => {
		const ids = await rowsIn(allMail, 1);

		const observed = await probe(receipts, ids);

		assert.deepEqual(observed.opened, []);
		assert.deepEqual([...observed.departed], [ids[0]]);
	});

	it("leaves a source folder the server no longer has undecided", async () => {
		const ids = await rowsIn(inbox, 1);
		imap.removeFolder("INBOX");

		const observed = await probe(receipts, ids);

		assert.equal(observed.departed.size, 0);
		assert.equal(observed.held.size, 0);
	});

	it("fails when the server does not answer, so that the queue tries again", async () => {
		const ids = await rowsIn(inbox, 1);
		for (const [verb, error] of [
			["EXAMINE", new Error("connection lost")],
			["EXAMINE", imapError("UNAVAILABLE", "try again later")],
			["EXAMINE", imapError("", "try again later")],
			["SEARCH", new Error("connection lost")],
		] as const) {
			imap.failNext[verb] = error;
			await assert.rejects(probe(receipts, ids), error);
		}
	});

	it("counts a row without a UID as gone from its folder, without asking", async () => {
		const ids = await rowsIn(inbox, 1);
		await store.message.renumberUids(inbox.mailboxId, [
			{ messageId: ids[0], uid: 1, newUid: 0 },
		]);

		const observed = await probe(receipts, ids);

		assert.deepEqual(observed.opened, []);
		assert.deepEqual([...observed.departed], ids);
	});

	it("refuses a source folder re-keyed under it", async () => {
		const ids = await rowsIn(inbox, 1);
		imap.expunge("INBOX", 1);
		imap.renumber("INBOX", 99);

		const observed = await probe(receipts, ids);

		assert.equal(observed.departed.size, 0);
		assert.equal(observed.held.size, 0);
	});
});

describe("whether a fetched mail is still in its folder", () => {
	// An open session need not have heard that a mail left, so the answer of one
	// that is only opened again may be old.
	it("selects the folder again, though it is the open one", async () => {
		const connection = imap.connection();
		await connection.openBox("INBOX");
		const { openBox } = connection;
		const reselected: unknown[] = [];
		connection.openBox = async (path, readOnly, reselect?: boolean) => {
			reselected.push(reselect);
			return openBox(path, readOnly);
		};
		const stays = imap.deliver("INBOX", eml({}));
		const leaves = imap.deliver("INBOX", eml({}));
		imap.expunge("INBOX", leaves);

		const held = await stillHeld(connection, inbox, [stays, leaves]);

		assert.deepEqual([...held], [stays]);
		assert.deepEqual(reselected, [true]);
	});
});
