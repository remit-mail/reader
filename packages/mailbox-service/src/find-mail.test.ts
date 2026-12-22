import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import type { StorageService } from "@remit/storage-service";
import { mailFinderFor } from "./find-mail.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
	storeBody,
	syncFolder,
} from "./test-helpers/test-store.js";

const DATE = "Tue, 14 Nov 2023 22:13:20 +0000";
const NAMED = { Date: DATE, "Message-ID": "<moved@example.com>" };

let store: Store;
let storage: StorageService;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let archive: MailboxItem;

beforeEach(async () => {
	store = await openStore();
	storage = store.storage();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	archive = await seedMailbox(store, account, "Archive");
	imap.addFolder("INBOX");
	imap.addFolder("Archive");
});

afterEach(() => store.close());

/** Looks in the Archive for a mail that arrived in the Inbox. */
const find = async (raw: Buffer, options: { stored: boolean }) => {
	const messageId = await arriveAt(store, imap, account, inbox, raw);
	if (options.stored) {
		await storeBody(store, storage, account, messageId, raw);
	}
	return mailFinderFor(
		{
			messageService: store.message,
			storageService: storage,
			log: silentLog,
		},
		account,
		messageId,
	)(imap.connection(), archive);
};

describe("finding a stored mail in a folder", () => {
	it("asks by Message-ID, never by an interpolated string", async () => {
		const hostile = '<a"b@example.com>';

		const found = await find(eml({ "Message-ID": hostile }), { stored: false });

		assert.deepEqual(found, { kind: "Absent" });
		assert.deepEqual(imap.commands("SEARCH").slice(-1), [
			`SEARCH Archive ${JSON.stringify([["HEADER", "Message-ID", hostile]])}`,
		]);
	});

	// RFC 3501 does not order a SEARCH response, so the fresh copy is the
	// highest uid returned rather than the last one returned.
	it("takes the highest match whatever order the server lists them in", async () => {
		imap.deliver("Archive", eml(NAMED), { uid: 40 });
		imap.deliver("Archive", eml(NAMED), { uid: 12 });

		assert.deepEqual(await find(eml(NAMED), { stored: true }), {
			kind: "Found",
			uid: 40,
		});
		assert.deepEqual(imap.commands("BODY"), []);
	});

	// The server may have rewritten the mail, or another client may have put
	// another one there. A UID would let a later delete hit that one.
	it("names no UID when the folder holds the mail with other content", async () => {
		imap.deliver("Archive", eml({ ...NAMED, Subject: "[SPAM] Hello" }));

		assert.deepEqual(await find(eml(NAMED), { stored: true }), {
			kind: "Unclear",
		});
	});

	it("takes a mail of the same size under a reused Message-ID for another mail", async () => {
		const reused = { ...NAMED, Date: "Wed, 15 Nov 2023 22:13:20 +0000" };
		imap.deliver("Archive", eml(reused));

		assert.deepEqual(await find(eml(NAMED), { stored: false }), {
			kind: "Absent",
		});
	});

	it("passes over a copy that another row lists", async () => {
		imap.deliver("Archive", eml(NAMED), { uid: 40 });
		await syncFolder(store, account, archive, imap);
		imap.deliver("Archive", eml(NAMED), { uid: 12 });

		assert.deepEqual(await find(eml(NAMED), { stored: true }), {
			kind: "Found",
			uid: 12,
		});
	});

	it("finds a mail without a Message-ID by its size and content", async () => {
		const mail = eml({ Date: DATE }, "the one that moved");
		imap.deliver("Archive", mail);
		imap.deliver("Archive", eml({ Date: DATE }, "one of equal size!"));
		imap.deliver(
			"Archive",
			eml({ Date: DATE }, "a longer one, never asked for"),
		);

		assert.deepEqual(await find(mail, { stored: true }), {
			kind: "Found",
			uid: 1,
		});
	});

	it("never asks for a mail without a Message-ID whose body was never stored", async () => {
		const mail = eml({ Date: DATE });
		imap.deliver("Archive", mail);

		assert.deepEqual(await find(mail, { stored: false }), {
			kind: "Unsearchable",
		});
	});
});
