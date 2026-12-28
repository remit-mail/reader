import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MailboxSyncStatus,
} from "@remit/domain-enums";
import { parseImapAttributes } from "./attribute-mapper.js";
import { MailboxSyncService } from "./mailbox-sync.js";
import {
	eml,
	type FakeImapConnection,
	FakeImapServer,
} from "./test-helpers/fake-imap.js";
import {
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
} from "./test-helpers/test-store.js";

describe("parseImapAttributes – locale invariance (#194)", () => {
	it("recognizes \\Sent regardless of folder name", () => {
		const dutch = parseImapAttributes(["\\HasNoChildren", "\\Sent"]);
		assert.deepEqual(dutch.specialUse, [MailboxSpecialUse.Sent]);

		const english = parseImapAttributes(["\\Sent"]);
		assert.deepEqual(english.specialUse, [MailboxSpecialUse.Sent]);
	});

	it("recognizes \\Drafts on a localized 'Concepten' folder", () => {
		const parsed = parseImapAttributes(["\\Drafts"]);
		assert.deepEqual(parsed.specialUse, [MailboxSpecialUse.Drafts]);
	});

	it("returns an empty list when no flag is present", () => {
		const parsed = parseImapAttributes(["\\HasNoChildren"]);
		assert.deepEqual(parsed.specialUse, []);
	});

	it("normalizes case: \\sent is treated the same as \\Sent", () => {
		const parsed = parseImapAttributes(["\\sent"]);
		assert.deepEqual(parsed.specialUse, [MailboxSpecialUse.Sent]);
	});
});

let store: Store;
let imap: FakeImapServer;
let account: AccountItem;

beforeEach(async () => {
	store = await openStore();
	imap = new FakeImapServer();
	account = await seedAccount(store);
});

afterEach(() => store.close());

const sweep = (connection: FakeImapConnection = imap.connection()) =>
	new MailboxSyncService(
		store.mailbox,
		store.mailboxSpecialUse,
		silentLog,
	).syncMailboxes(
		{ accountId: account.accountId },
		connection,
		async () => {},
		async () => {},
	);

const rows = async () =>
	(await store.mailbox.listAllByAccount(account.accountId)).sort((a, b) =>
		a.fullPath.localeCompare(b.fullPath),
	);

const paths = async () => (await rows()).map((mailbox) => mailbox.fullPath);

const row = (mailbox: MailboxItem) =>
	store.mailbox.get(account.accountId, mailbox.mailboxId);

const byPath = async (fullPath: string) => {
	const found = await store.mailbox.findByPath(account.accountId, fullPath);
	if (!found) throw new Error(`no row at ${fullPath}`);
	return found;
};

const inState = async (
	fullPath: string,
	syncStatus: MailboxItem["syncStatus"],
	pendingPath?: string,
) => {
	const mailbox = await seedMailbox(store, account, fullPath, {
		overrides: { syncStatus },
	});
	if (!pendingPath) return mailbox;
	const recorded = await store.mailbox.transition(
		account.accountId,
		mailbox.mailboxId,
		{ from: [syncStatus], to: syncStatus, set: { pendingPath } },
	);
	if (!recorded) throw new Error(`could not record ${pendingPath}`);
	return recorded;
};

describe("the STATUS sweep and the mailbox cursor", () => {
	const swept = async () => {
		imap.addFolder("INBOX", { uidValidity: 1 });
		imap.deliver("INBOX", eml({}));
		await sweep();
		return byPath("INBOX");
	};

	it("trips cursor_invalid without touching the message-sync cursor", async () => {
		const inbox = await swept();
		imap.renumber("INBOX", 2);

		const { unsyncedMailboxIds } = await sweep();

		assert.deepEqual(unsyncedMailboxIds, [inbox.mailboxId]);
		const after = await row(inbox);
		assert.equal(after.cursorState, MailboxCursorState.cursor_invalid);
		assert.equal(after.highestModseq, inbox.highestModseq);
	});

	for (const condstore of [true, false]) {
		it(`names a folder until message sync applies its new mail (condstore ${condstore})`, async () => {
			imap.condstore = condstore;
			const inbox = await swept();
			await store.mailbox.update(account.accountId, inbox.mailboxId, {
				uidNext: 2,
				highestModseq: condstore ? imap.highestModseq("INBOX").toString() : "0",
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			});
			assert.deepEqual((await sweep()).unsyncedMailboxIds, []);
			imap.deliver("INBOX", eml({}));

			await sweep();
			const second = await sweep();

			assert.deepEqual(second.unsyncedMailboxIds, [inbox.mailboxId]);
		});
	}

	it("writes nothing when only the server mod-sequence moved", async () => {
		const inbox = await swept();
		imap.store("INBOX", [1], ["\\Flagged"]);

		await sweep();

		assert.deepEqual(await row(inbox), inbox);
	});
});

describe("a folder with nothing new", () => {
	it("is stamped as fully synced by the sweep itself", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Empty");
		const empty = await seedMailbox(store, account, "Empty", {
			overrides: {
				highestModseq: imap.highestModseq("Empty").toString(),
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			},
		});

		await sweep();

		const after = await row(empty);
		assert.ok(after.lastMessageSyncAt > empty.lastMessageSyncAt);
		assert.equal(after.initialSyncCompletedAt, after.lastMessageSyncAt);
	});

	it("leaves the count of mail marked as deleted to message sync", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Drafts");
		imap.deliver("Drafts", eml({}), { flags: ["\\Seen", "\\Deleted"] });
		const drafts = await seedMailbox(store, account, "Drafts", {
			overrides: {
				uidNext: 2,
				messageCount: 1,
				deletedCount: 3,
				highestModseq: imap.highestModseq("Drafts").toString(),
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			},
		});

		const { unsyncedMailboxIds } = await sweep();

		assert.ok(!unsyncedMailboxIds.includes(drafts.mailboxId));
		assert.equal((await row(drafts)).deletedCount, 3);
	});

	it("keeps what message sync saved after the server answered STATUS", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Empty");
		const empty = await seedMailbox(store, account, "Empty", {
			overrides: {
				highestModseq: imap.highestModseq("Empty").toString(),
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			},
		});
		const connection = imap.connection();
		const status = connection.readMailboxStatus;
		let saved: MailboxItem | undefined;
		connection.readMailboxStatus = async (path) => {
			const answer = await status(path);
			if (path === "Empty") {
				saved = await store.mailbox.update(account.accountId, empty.mailboxId, {
					messageCount: 3,
					highWaterMarkUid: 3,
					lastSyncUid: 2,
					lastMessageSyncAt: 2,
				});
			}
			return answer;
		};

		await sweep(connection);

		assert.deepEqual(await row(empty), saved);
	});
});

describe("a server that answers the STATUS of all folders in one command", () => {
	const PATHS = ["INBOX", "Archive", "Lists", "Travel"];

	const readToTheEnd = async () => {
		for (const { mailboxId, fullPath } of await rows()) {
			await store.mailbox.update(account.accountId, mailboxId, {
				uidNext: imap.folder(fullPath).uidNext,
				highestModseq: imap.condstore
					? imap.highestModseq(fullPath).toString()
					: "0",
				lastMessageSyncAt: 1,
				initialSyncCompletedAt: 1,
			});
		}
	};

	const settled = async () => {
		imap.listStatus = true;
		for (const path of PATHS) {
			imap.addFolder(path);
			imap.deliver(path, eml({}));
		}
		await sweep();
		await readToTheEnd();
		imap.log.length = 0;
	};

	for (const condstore of [true, false]) {
		it(`is asked again only for the folders with other counts (condstore ${condstore})`, async () => {
			imap.condstore = condstore;
			await settled();
			assert.deepEqual((await sweep()).unsyncedMailboxIds, []);
			assert.deepEqual(imap.commands("STATUS"), []);
			assert.ok((await byPath("Travel")).lastMessageSyncAt > 1);
			imap.deliver("Archive", eml({}));
			imap.empty("Lists");

			const { unsyncedMailboxIds } = await sweep();

			const archive = await byPath("Archive");
			const lists = await byPath("Lists");
			assert.deepEqual(
				unsyncedMailboxIds.toSorted(),
				[archive.mailboxId, lists.mailboxId].toSorted(),
			);
			assert.equal(archive.messageCount, 2);
			assert.equal(lists.messageCount, 0);
			assert.deepEqual(imap.commands("STATUS").toSorted(), [
				"STATUS Archive",
				"STATUS Lists",
			]);
		});
	}

	it("finds a folder where only a mark changed", async () => {
		await settled();
		imap.store("Travel", [1], ["\\Flagged"]);

		const { unsyncedMailboxIds } = await sweep();

		assert.deepEqual(unsyncedMailboxIds, [(await byPath("Travel")).mailboxId]);
	});

	it("stores no count that is old by the time its folder has its turn", async () => {
		await settled();
		imap.empty("Lists");
		imap.justBefore.set("STATUS Lists", () => {
			imap.deliver("Lists", eml({}));
			imap.deliver("Lists", eml({}));
		});

		await sweep();

		assert.equal((await byPath("Lists")).messageCount, 2);
	});
});

describe("reconciling the folder list", () => {
	for (const syncStatus of [
		MailboxSyncStatus.pending,
		MailboxSyncStatus.deleting,
	]) {
		it(`keeps a ${syncStatus} folder the server omits or lists as \\Noselect`, async () => {
			imap.addFolder("INBOX");
			imap.addFolder("Half", { attributes: ["\\Noselect"] });
			await inState("New Folder", syncStatus);
			await inState("Half", syncStatus);

			const result = await sweep();

			assert.equal(result.deleted, 0);
			assert.deepEqual(await paths(), ["Half", "INBOX", "New Folder"]);
		});
	}

	it("deletes a synced folder that has left the server", async () => {
		imap.addFolder("INBOX");
		await seedMailbox(store, account, "Old Folder");

		const result = await sweep();

		assert.equal(result.deleted, 1);
		assert.deepEqual(await paths(), ["INBOX"]);
	});

	it("discovers a new folder as synced", async () => {
		imap.addFolder("INBOX");

		await sweep();

		assert.equal((await byPath("INBOX")).syncStatus, MailboxSyncStatus.synced);
	});

	it("discovers a failed rename's target as a folder of its own", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Archive/2025");
		imap.addFolder("Records/2025");
		await inState("Archive/2025", MailboxSyncStatus.failed, "Records/2025");

		await sweep();

		assert.deepEqual(await paths(), ["Archive/2025", "INBOX", "Records/2025"]);
	});
});

describe("a lookalike of a flagged folder", () => {
	it("keeps folders called Deleted and Bin beside the flagged Trash", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Trash", { attributes: ["\\Trash"] });
		imap.addFolder("Deleted");
		imap.addFolder("Bin");

		await sweep();

		assert.deepEqual(await paths(), ["Bin", "Deleted", "INBOX", "Trash"]);
	});

	it("keeps every localized candidate beside a flagged folder on repeated sweeps", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("[Gmail]/Trash", { attributes: ["\\Trash"] });
		const candidates = [
			"Trash",
			"INBOX/Prullenbak",
			"Verwijderde items",
			"Papierkorb",
			"Corbeille",
		];
		for (const path of candidates) imap.addFolder(path);
		await sweep();
		const result = await sweep();
		assert.equal(result.deleted, 0);
		assert.deepEqual(
			await paths(),
			["[Gmail]/Trash", "INBOX", ...candidates].sort((a, b) =>
				a.localeCompare(b),
			),
		);
	});

	it("keeps a folder that holds a role of its own", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Archive", { attributes: ["\\Archive"] });
		imap.addFolder("INBOX/All Mail");

		await sweep();

		assert.deepEqual(await paths(), ["Archive", "INBOX", "INBOX/All Mail"]);
	});
});

describe("a folder whose role the server takes away", () => {
	it("loses the role everywhere and is unchanged in the sweep after that", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Sent", { attributes: ["\\Sent"] });
		await sweep();
		const sent = await byPath("Sent");
		assert.deepEqual(sent.specialUse, [MailboxSpecialUse.Sent]);
		imap.folder("Sent").attributes = [];

		await sweep();

		assert.equal((await row(sent)).specialUse, undefined);
		assert.deepEqual(
			await store.mailboxSpecialUse.listByMailboxId(sent.mailboxId),
			[],
		);
		assert.equal((await sweep()).updated, 0);
	});
});

describe("a folder leaving mid-sweep", () => {
	const statusFailingFor = (
		path: string,
		before: () => Promise<unknown>,
		message: string,
	) => {
		const connection = imap.connection();
		const status = connection.readMailboxStatus;
		connection.readMailboxStatus = async (asked) => {
			if (asked !== path) return status(asked);
			await before();
			throw new Error(message);
		};
		return connection;
	};

	it("asks no STATUS of a folder mid-mutation and leaves its row alone", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Doomed");
		const doomed = await inState("Doomed", MailboxSyncStatus.deleting);
		const connection = imap.connection();
		const asked: string[] = [];
		const status = connection.readMailboxStatus;
		connection.readMailboxStatus = (path) => {
			asked.push(path);
			return status(path);
		};

		await sweep(connection);

		assert.deepEqual(asked, ["INBOX"]);
		assert.deepEqual(await row(doomed), doomed);
	});

	it("finishes the sweep when the folder whose STATUS failed has been deleted", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Doomed");
		await sweep();
		const doomed = await byPath("Doomed");

		await assert.doesNotReject(
			sweep(
				statusFailingFor(
					"Doomed",
					() => store.mailbox.delete(account.accountId, doomed.mailboxId),
					"Mailbox doesn't exist: Doomed",
				),
			),
		);
	});

	for (const known of [true, false]) {
		it(`finishes the sweep when another program deletes ${known ? "a folder" : "a new folder"} during it`, async () => {
			imap.addFolder("Doomed");
			imap.addFolder("INBOX");
			if (known) await sweep();
			const connection = imap.connection();
			const status = connection.readMailboxStatus;
			connection.readMailboxStatus = async (path) => {
				if (path === "Doomed") imap.removeFolder(path);
				return status(path);
			};

			const { unsyncedMailboxIds } = await sweep(connection);

			const inbox = await byPath("INBOX");
			assert.deepEqual(unsyncedMailboxIds, [inbox.mailboxId]);
			await sweep();
			assert.deepEqual(await paths(), ["INBOX"]);
		});
	}

	it("leaves every row alone when its list turns out to be out of date", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Archive");
		await sweep();
		const archive = await byPath("Archive");
		imap.renameFolder("Archive", "Archive 2026");
		imap.justBefore.set("STATUS Archive 2026", () =>
			imap.renameFolder("Archive 2026", "Archive"),
		);

		await sweep();
		await sweep();

		assert.equal((await byPath("Archive")).mailboxId, archive.mailboxId);
	});

	it("fails the sweep when the server has no INBOX", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Archive");
		await sweep();
		const connection = imap.connection();
		connection.listMailboxes = async () => [];
		connection.readMailboxStatus = async (path) => {
			throw Object.assign(new Error(`Mailbox doesn't exist: ${path}`), {
				code: "NotFound",
			});
		};

		await assert.rejects(sweep(connection), /doesn't exist: INBOX/);

		assert.deepEqual(await paths(), ["Archive", "INBOX"]);
	});

	it("fails the sweep when the folder whose STATUS failed is still live", async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Doomed");
		await sweep();

		await assert.rejects(
			sweep(
				statusFailingFor("Doomed", async () => {}, "connection reset by peer"),
			),
			/connection reset by peer/,
		);
	});
});

describe("a folder that is not in the server's list", () => {
	const listedOnce = async () => {
		imap.addFolder("INBOX");
		imap.addFolder("Archive");
		await sweep();
		return byPath("Archive");
	};

	it("keeps its row while the server still answers for it", async () => {
		const archive = await listedOnce();
		imap.hiddenFromList.add("Archive");

		await sweep();

		assert.equal((await byPath("Archive")).mailboxId, archive.mailboxId);
	});

	it("loses its row when the server says that it doesn't exist", async () => {
		await listedOnce();
		imap.renameFolder("Archive", "Old mail");

		await sweep();

		assert.deepEqual(await paths(), ["INBOX", "Old mail"]);
		assert.equal(imap.commands("STATUS").at(-1), "STATUS Archive");
	});

	it("keeps its row and fails the sweep when the connection is lost at that question", async () => {
		const archive = await listedOnce();
		imap.removeFolder("Archive");

		const connection = imap.connection();
		const status = connection.readMailboxStatus;
		connection.readMailboxStatus = async (path) => {
			if (path === "Archive") throw new Error("connection reset by peer");
			return status(path);
		};

		await assert.rejects(sweep(connection), /connection reset by peer/);

		assert.equal((await byPath("Archive")).mailboxId, archive.mailboxId);
	});

	it("is there once when only the capitals of its name changed and the server answers to both", async () => {
		await listedOnce();
		imap.renameFolder("Archive", "ARCHIVE");
		const connection = imap.connection();
		const status = connection.readMailboxStatus;
		connection.readMailboxStatus = (path) =>
			status(path === "Archive" ? "ARCHIVE" : path);

		await sweep(connection);

		assert.deepEqual(await paths(), ["ARCHIVE", "INBOX"]);
	});
});

for (const listStatus of [false, true]) {
	describe(`a folder whose STATUS the server refuses (list-status ${listStatus})`, () => {
		beforeEach(() => {
			imap.listStatus = listStatus;
		});

		it("gets no row on first sight while the other folders sync", async () => {
			imap.addFolder("INBOX");
			imap.addFolder("Shared/Team");
			imap.refusesStatus.add("Shared/Team");
			imap.deliver("INBOX", eml({}));

			await sweep();

			assert.deepEqual(await paths(), ["INBOX"]);
			assert.equal((await byPath("INBOX")).messageCount, 1);
		});

		it("marks a folder that was readable before and keeps its stored status", async () => {
			imap.addFolder("INBOX");
			imap.addFolder("Shared/Team");
			await sweep();
			const before = await byPath("Shared/Team");
			imap.refusesStatus.add("Shared/Team");

			await sweep();

			const after = await row(before);
			assert.equal(after.statusRefused, true);
			assert.equal(after.uidValidity, before.uidValidity);
			assert.equal(after.cursorState, MailboxCursorState.normal);
		});

		it("clears the refusal once STATUS answers again", async () => {
			imap.addFolder("INBOX");
			imap.addFolder("Shared/Team");
			await sweep();
			imap.refusesStatus.add("Shared/Team");
			await sweep();
			imap.refusesStatus.delete("Shared/Team");

			await sweep();

			const after = await byPath("Shared/Team");
			assert.equal(after.statusRefused, false);
			assert.equal(after.cursorState, MailboxCursorState.normal);
		});
	});
}
