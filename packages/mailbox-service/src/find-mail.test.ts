import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import type { StorageService } from "@remit/storage-service";
import { contentHashOf } from "./content-hash.js";
import { mailFinderFor } from "./find-mail.js";
import { MAX_COMPARED_BYTES } from "./identify-sightings.js";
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

const finderFor = (messageId: string) =>
	mailFinderFor(
		{
			messageService: store.message,
			storageService: storage,
			log: silentLog,
		},
		account,
		messageId,
	);

/** Looks in the Archive for a mail that arrived in the Inbox. */
const find = async (raw: Buffer, options: { stored: boolean }) => {
	const messageId = await arriveAt(store, imap, account, inbox, raw);
	if (options.stored) {
		await storeBody(store, storage, account, messageId, raw);
	}
	return finderFor(messageId)(imap.connection(), archive);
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

	// Dovecot 2.3.21 decodes the header before it searches, and finds no such mail.
	it("does not say absent for a Message-ID with an encoded word", async () => {
		const id = "<=?utf-8?Q?abc=20d?=@example.com>";

		assert.deepEqual(
			await find(eml({ ...NAMED, "Message-ID": id }), { stored: true }),
			{ kind: "Unclear" },
		);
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

	it("finds a mail without a Message-ID by its content, also when the server added a header", async () => {
		const body = "the one that moved";
		imap.deliver("Archive", eml({ "X-Filed-By": "server", Date: DATE }, body));
		imap.deliver("Archive", eml({ Date: DATE }, "one of equal size!"));
		imap.deliver("Archive", eml({ Date: DATE, Subject: "Other" }, body));

		assert.deepEqual(await find(eml({ Date: DATE }, body), { stored: true }), {
			kind: "Found",
			uid: 1,
		});
		assert.deepEqual(imap.commands("BODY"), [
			"BODY Archive 2",
			"BODY Archive 1",
		]);
	});

	describe("of a mail without a Message-ID that was filed under another arrival day", () => {
		const findRefiled = (mail: Buffer) => {
			imap.deliver("Archive", mail, { internalDate: new Date(0) });
			return find(mail, { stored: true });
		};

		for (const [form, date] of [
			["an ISO", "2023-11-14T22:13:20Z"],
			["a folded", "Tue, 14 Nov 2023\r\n 22:13:20\r\n +0000"],
			["a commented", 'Tue, 14 Nov 2023 22:13:20 +0000 (at 10:00 "UTC")'],
		]) {
			it(`finds it by ${form} Date`, async () => {
				assert.deepEqual(await findRefiled(eml({ Date: date })), {
					kind: "Found",
					uid: 1,
				});
			});
		}

		// A server may decode a header before it searches, so these say nothing.
		for (const [form, headers] of [
			[
				"an encoded comment",
				{ Date: "Tue, 14 Nov 2023 22:13:20 +0000 (=?utf-8?Q?=C3=A9t=C3=A9?=)" },
			],
			["a non-ASCII comment", { Date: "2023-11-14T22:13:20Z (\u00e9t\u00e9)" }],
			["its time in a comment", { Date: "14 Nov 2023 (at 22:13:20 )" }],
			["no time", { Date: "14 Nov 2023" }],
			["a second Date", { Date: DATE, date: DATE }],
		] satisfies [string, Record<string, string>][]) {
			it(`answers in doubt for a Date with ${form}`, async () => {
				assert.deepEqual(await findRefiled(eml(headers)), { kind: "Unclear" });
			});
		}
	});

	for (const [kind, headers] of [
		["without a Message-ID", { Date: DATE }],
		["with one", NAMED],
	] satisfies [string, Record<string, string>][]) {
		it(`reads the stored body of a mail ${kind} and without a hash once`, async (t) => {
			const mail = eml(headers);
			for (const folder of ["Archive", "Other"]) {
				if (folder === "Other") imap.addFolder(folder);
				imap.deliver(folder, eml(headers, "rewritten"));
				imap.deliver(folder, eml(headers, "rewritten again"));
			}
			const messageId = await arriveAt(store, imap, account, inbox, mail);
			await storeBody(store, storage, account, messageId, mail);
			const retrieve = t.mock.method(storage, "retrieve");

			const finder = finderFor(messageId);
			for (const fullPath of ["Archive", "Other"]) {
				assert.deepEqual(await finder(imap.connection(), { fullPath }), {
					kind: "Unclear",
				});
			}

			assert.equal(retrieve.mock.callCount(), 1);
			assert.equal(
				(await store.message.get(messageId)).contentHash,
				contentHashOf(mail),
			);
		});
	}

	it("finds a mail with neither a Message-ID nor a Date by the day it arrived", async () => {
		const mail = eml({ Date: "" });
		imap.deliver("Archive", mail);

		assert.deepEqual(await find(mail, { stored: true }), {
			kind: "Found",
			uid: 1,
		});
	});

	describe("says a mail without a Message-ID is absent", () => {
		it("when the folder holds none that looks the same", async () => {
			imap.deliver("Archive", eml({ Date: DATE, Subject: "Other" }));

			assert.deepEqual(await find(eml({ Date: DATE }), { stored: true }), {
				kind: "Absent",
			});
		});

		it("never when one looks the same with other content", async () => {
			imap.deliver("Archive", eml({ Date: DATE }, "rewritten"));

			assert.deepEqual(await find(eml({ Date: DATE }), { stored: true }), {
				kind: "Unclear",
			});
		});

		it("never when the one that looks the same is too large to compare", async () => {
			const mail = eml({ Date: DATE }, "a".repeat(MAX_COMPARED_BYTES));
			imap.deliver("Archive", mail);
			imap.onFetchBody = async () => assert.fail("a body was read");

			assert.deepEqual(await find(mail, { stored: true }), {
				kind: "Unclear",
			});
		});

		it("never when its stored body is gone, so its Date as written is not known", async () => {
			const mail = eml({ Date: DATE });
			const messageId = await arriveAt(store, imap, account, inbox, mail);
			await store.message.update(messageId, {
				contentHash: contentHashOf(mail),
			});

			assert.deepEqual(await finderFor(messageId)(imap.connection(), archive), {
				kind: "Unclear",
			});
		});

		it("never when it has no Date either, because the server may have given it another arrival day", async () => {
			const mail = eml({ Date: "" });
			imap.deliver("Archive", mail, { internalDate: new Date(0) });

			assert.deepEqual(await find(mail, { stored: true }), {
				kind: "Unclear",
			});
		});
	});

	it("does not say absent when a mail with the Message-ID and no Date arrived on another day", async () => {
		const mail = eml({ Date: "", "Message-ID": "<undated@example.com>" });
		imap.deliver("Archive", mail, { internalDate: new Date(0) });

		assert.deepEqual(await find(mail, { stored: true }), { kind: "Unclear" });
	});

	it("asks for the envelopes of 1,200 matches 500 at a time", async () => {
		const other = eml({ Date: DATE, Subject: "Other" });
		for (let count = 0; count < 1200; count++) imap.deliver("Archive", other);

		assert.deepEqual(await find(eml({ Date: DATE }), { stored: true }), {
			kind: "Absent",
		});
		assert.deepEqual(
			imap
				.commands("FETCH")
				.filter((line) => line.startsWith("FETCH Archive "))
				.map((line) => line.split(",").length),
			[500, 500, 200],
		);
	});

	it("never asks for a mail without a Message-ID whose body was never stored", async () => {
		const mail = eml({ Date: DATE });
		imap.deliver("Archive", mail);

		assert.deepEqual(await find(mail, { stored: false }), {
			kind: "Unsearchable",
		});
	});
});
