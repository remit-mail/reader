import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { MailboxSpecialUse, MessageSystemFlag } from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import { contentHashOf } from "./content-hash.js";
import { MAX_COMPARED_BYTES } from "./identify-sightings.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	messageAtUid,
	openStore,
	type Store,
	seedAccount,
	seedMailbox,
	storeBody,
	syncFolder,
} from "./test-helpers/test-store.js";

const DATE = "Tue, 14 Nov 2023 22:13:20 +0000";
const PLAIN = eml({ Date: DATE }, "the first body");
const LOOKALIKE = eml({ Date: DATE }, "the other body");
const SHARED = { Date: DATE, "Message-ID": "<named@example.com>" };
const NAMED = eml(SHARED);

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

const sync = (mailbox: MailboxItem) =>
	syncFolder(store, account, mailbox, imap, storage);

const arrive = async (mailbox: MailboxItem, raw: Buffer) => {
	const uid = imap.deliver(mailbox.fullPath, raw);
	await sync(mailbox);
	const { messageId } = await messageAtUid(store, mailbox, uid);
	return { uid, messageId };
};

/** Another client moves the mail. */
const move = async (from: MailboxItem, uid: number, to: MailboxItem) => {
	const client = imap.connection();
	await client.openBox(from.fullPath, false);
	const { uidMap } = await client.moveMessages([uid], to.fullPath);
	const moved = uidMap.get(uid);
	assert.ok(moved !== undefined);
	return moved;
};

/** The local half of a move by Remit; the mail server has not heard of it yet. */
const startMove = (
	messageId: string,
	from: MailboxItem,
	uid: number,
	to: MailboxItem,
) =>
	store.message.transitionPlacement(
		messageId,
		{ status: "active", mailboxId: from.mailboxId, uid },
		{
			status: "moving",
			mailboxId: to.mailboxId,
			originalMailboxId: from.mailboxId,
			originalUid: uid,
		},
	);

const watermark = async (mailbox: MailboxItem) =>
	(await store.mailbox.get(account.accountId, mailbox.mailboxId))
		.highWaterMarkUid;

/** Run `then` right before the store's next `method`, as another process would. */
const beforeNext = (
	method: "saveSighted" | "renumberUids" | "listIdentityCandidates",
	then: () => Promise<unknown>,
) => {
	const call = store.message[method].bind(store.message);
	store.message[method] = (async (...args: never[]) => {
		store.message[method] = call as never;
		await then();
		return (call as (...given: never[]) => unknown)(...args);
	}) as never;
};

const rows = async () =>
	(
		await Promise.all(
			[inbox, archive].map(({ mailboxId }) =>
				store.message.listAllByMailbox(mailboxId),
			),
		)
	)
		.flat()
		.map(({ messageId, mailboxId, uid }) => ({ messageId, mailboxId, uid }));

const isRead = async (messageId: string) =>
	(await store.threadMessage.getByMessageId(account.accountConfigId, messageId))
		.isRead;

const downloads = () => imap.commands("BODY").length;

describe("a mail without a Message-ID keeps its row", () => {
	it("when another client moves it, by its content", async () => {
		const { uid, messageId } = await arrive(inbox, PLAIN);
		await storeBody(store, storage, account, messageId, PLAIN);
		const moved = await move(inbox, uid, archive);

		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid: moved },
		]);
		assert.equal(downloads(), 1);
		assert.equal(
			(await store.message.get(messageId)).contentHash,
			contentHashOf(PLAIN),
		);
	});

	it("when another client moves it before its body was stored, by its size", async () => {
		const { uid, messageId } = await arrive(inbox, PLAIN);
		const moved = await move(inbox, uid, archive);

		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid: moved },
		]);
		assert.equal(downloads(), 0);
	});

	it("when it leaves the folder and comes back", async () => {
		const { uid, messageId } = await arrive(inbox, PLAIN);
		await storeBody(store, storage, account, messageId, PLAIN);
		const back = await move(archive, await move(inbox, uid, archive), inbox);

		await sync(inbox);
		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: inbox.mailboxId, uid: back },
		]);
	});

	it("while a move of our own is still to write its new UID", async () => {
		const { uid, messageId } = await arrive(inbox, PLAIN);
		await startMove(messageId, inbox, uid, archive);
		const moved = await move(inbox, uid, archive);

		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid },
		]);
		assert.equal(await watermark(archive), 0);

		await store.message.updateUid(messageId, moved, archive.mailboxId);
		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid: moved },
		]);
		assert.equal(await watermark(archive), moved);
	});
});

it("syncs a folder past a mail that is too large to compare, and claims no row for it", async () => {
	const large = eml({ Date: DATE }, "a".repeat(MAX_COMPARED_BYTES));
	const { uid, messageId } = await arrive(inbox, large);
	await storeBody(store, storage, account, messageId, large);
	imap.onFetchBody = async () => assert.fail("a body was read");
	const older = imap.deliver("Archive", NAMED);
	const moved = await move(inbox, uid, archive);
	const newer = imap.deliver("Archive", eml({ Date: DATE, Subject: "Other" }));

	await sync(archive);

	const listed = await rows();
	assert.deepEqual(
		listed
			.filter((row) => row.mailboxId === archive.mailboxId)
			.map((row) => row.uid)
			.sort(),
		[older, moved, newer],
	);
	assert.deepEqual(
		listed.filter((row) => row.messageId === messageId),
		[{ messageId, mailboxId: inbox.mailboxId, uid }],
	);
	assert.equal(await watermark(archive), newer);
});

describe("a move of our own that ends between the two reads of a sync", () => {
	/** The mail server has moved the mail, and Remit still has to write its new UID. */
	const almostMoved = async () => {
		const { uid, messageId } = await arrive(inbox, NAMED);
		await startMove(messageId, inbox, uid, archive);
		const moved = await move(inbox, uid, archive);
		beforeNext("listIdentityCandidates", () =>
			store.message.updateUid(messageId, moved, archive.mailboxId),
		);
		return { mailboxId: archive.mailboxId, messageId, uid: moved };
	};

	it("leaves the mail its one row, and the folder moves on", async () => {
		const row = await almostMoved();

		await sync(archive);

		assert.deepEqual(await rows(), [row]);
		assert.equal(await watermark(archive), row.uid);
	});

	it("still gives a second copy in the folder a row of its own", async () => {
		const older = imap.deliver("Archive", NAMED);
		const row = await almostMoved();
		const newer = imap.deliver("Archive", NAMED);

		await sync(archive);

		const listed = await rows();
		assert.deepEqual(listed.map(({ uid }) => uid).sort(), [
			older,
			row.uid,
			newer,
		]);
		assert.deepEqual(
			listed.filter(({ messageId }) => messageId === row.messageId),
			[row],
		);
		assert.equal(await watermark(archive), newer);
	});
});

describe("two mails that look alike", () => {
	it("are told apart by content when one has left", async () => {
		const first = await arrive(inbox, PLAIN);
		await storeBody(store, storage, account, first.messageId, PLAIN);
		imap.expunge("INBOX", first.uid);
		const second = await arrive(archive, LOOKALIKE);

		assert.notEqual(second.messageId, first.messageId);
		assert.equal((await rows()).length, 2);
		assert.equal(downloads(), 1);
	});

	it("each keep their own row when both move", async () => {
		const first = await arrive(inbox, PLAIN);
		const second = await arrive(inbox, LOOKALIKE);
		await storeBody(store, storage, account, first.messageId, PLAIN);
		await storeBody(store, storage, account, second.messageId, LOOKALIKE);
		const secondUid = await move(inbox, second.uid, archive);
		const firstUid = await move(inbox, first.uid, archive);

		await sync(archive);

		assert.equal(
			(await messageAtUid(store, archive, firstUid)).messageId,
			first.messageId,
		);
		assert.equal(
			(await messageAtUid(store, archive, secondUid)).messageId,
			second.messageId,
		);
	});
});

describe("a Message-ID that two mails share", () => {
	for (const [what, other] of [
		[
			"another Date",
			eml({
				Date: "Wed, 15 Nov 2023 08:00:00 +0000",
				"Message-ID": "<named@example.com>",
			}),
		],
		["the same Date", eml(SHARED, "another body")],
	] as const) {
		it(`gives each its own row and read state, with ${what}`, async () => {
			const first = await arrive(inbox, NAMED);
			const second = await arrive(inbox, other);
			assert.notEqual(second.messageId, first.messageId);

			await sync(inbox);
			imap.store("INBOX", [second.uid], [MessageSystemFlag.Seen]);
			await sync(inbox);

			assert.equal(await isRead(first.messageId), false);
			assert.equal(await isRead(second.messageId), true);
		});
	}

	it("gives each its own row when both arrive in one batch", async () => {
		imap.deliver("INBOX", NAMED);
		imap.deliver("INBOX", NAMED);

		await sync(inbox);

		assert.deepEqual((await rows()).map((row) => row.uid).sort(), [1, 2]);
	});
});

describe("All Mail, after another mail program removed a label", () => {
	const removeFolder = async (mailbox: MailboxItem) => {
		imap.removeFolder(mailbox.fullPath);
		await store.mailbox.delete(account.accountId, mailbox.mailboxId);
	};

	const seedAllMail = async () => {
		imap.addFolder("[Gmail]/All Mail");
		return seedMailbox(store, account, "[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
	};

	it("lists the mail on the row it had", async () => {
		const { messageId } = await arrive(archive, NAMED);
		const allMail = await seedAllMail();
		await removeFolder(archive);

		const listed = await arrive(allMail, NAMED);

		assert.equal(listed.messageId, messageId);
	});

	it("lists another version of the mail, also when the inbox has one too", async () => {
		const first = await arrive(archive, NAMED);
		const second = await arrive(inbox, eml(SHARED, "a longer second body"));
		const allMail = await seedAllMail();
		await removeFolder(archive);

		const third = await arrive(
			allMail,
			eml(SHARED, "a third body, longer than both others"),
		);

		assert.equal(
			new Set([first.messageId, second.messageId, third.messageId]).size,
			3,
		);
		assert.equal(await watermark(allMail), third.uid);
	});
});

describe("what identifying a batch costs", () => {
	it("is no body download for an ordinary move", async () => {
		const { uid, messageId } = await arrive(inbox, NAMED);
		await storeBody(store, storage, account, messageId, NAMED);
		const moved = await move(inbox, uid, archive);

		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid: moved },
		]);
		assert.equal(downloads(), 0);
	});

	it("is two reads, however many mails it holds", async () => {
		for (let i = 0; i < 30; i++) {
			imap.deliver("INBOX", eml({ "Message-ID": `<m${i}@example.com>` }));
		}
		const reads: string[] = [];
		for (const name of ["listByUids", "listIdentityCandidates"] as const) {
			const read = store.message[name].bind(store.message);
			store.message[name] = ((...args: never[]) => {
				reads.push(name);
				return (read as (...given: never[]) => unknown)(...args);
			}) as never;
		}

		await sync(inbox);

		assert.deepEqual(reads, ["listByUids", "listIdentityCandidates"]);
	});
});

it("gives the server's flags to both rows an older split left at one UID", async () => {
	const { uid, messageId } = await arrive(inbox, PLAIN);
	const other = await arrive(archive, LOOKALIKE);
	await store.message.updateUid(other.messageId, uid, inbox.mailboxId);
	await sync(inbox);
	imap.store("INBOX", [uid], [MessageSystemFlag.Seen]);

	await sync(inbox);

	assert.equal(await isRead(messageId), true);
	assert.equal(await isRead(other.messageId), true);
});

it("lists a mail another client files where our own move is bringing the same mail", async () => {
	const { uid, messageId } = await arrive(inbox, NAMED);
	await startMove(messageId, inbox, uid, archive);
	const copied = imap.deliver("Archive", NAMED);
	await sync(archive);

	const moved = await move(inbox, uid, archive);
	await store.message.updateUid(messageId, moved, archive.mailboxId);
	await sync(archive);

	assert.equal(
		(await messageAtUid(store, archive, moved)).messageId,
		messageId,
	);
	assert.notEqual(
		(await messageAtUid(store, archive, copied)).messageId,
		messageId,
	);
});

describe("two rounds that sync at the same time", () => {
	const subjects = async (messageId: string) => {
		const data = await store.envelope.getMessageData(messageId);
		return data.envelope.map((envelope) => envelope.subject);
	};
	const first = eml({ ...SHARED, Subject: "first" });
	const second = eml({ ...SHARED, Subject: "second" }, "a longer body");

	it("never store one mail on the row the other took for another mail", async () => {
		const inInbox = imap.deliver("INBOX", first);
		const inArchive = imap.deliver("Archive", second);
		beforeNext("saveSighted", () => sync(archive));

		await sync(inbox);
		const taken = await messageAtUid(store, archive, inArchive);
		assert.deepEqual(await subjects(taken.messageId), ["second"]);
		assert.equal((await rows()).length, 1);

		await sync(inbox);
		const other = await messageAtUid(store, inbox, inInbox);
		assert.notEqual(other.messageId, taken.messageId);
		assert.deepEqual(await subjects(other.messageId), ["first"]);
		assert.deepEqual(await subjects(taken.messageId), ["second"]);
	});

	it("leave a row to the user's move that lands in between", async () => {
		const { uid, messageId } = await arrive(inbox, NAMED);
		await move(inbox, uid, archive);
		const sent = await seedMailbox(store, account, "Sent");
		beforeNext("saveSighted", () => startMove(messageId, inbox, uid, sent));

		await sync(archive);

		const row = await store.message.get(messageId);
		assert.equal(row.mailboxId, sent.mailboxId);
		assert.equal(row.status, "moving");
	});
});

it("fails the round when a body cannot be downloaded, and settles the mail on the retry", async () => {
	const { uid, messageId } = await arrive(inbox, PLAIN);
	await storeBody(store, storage, account, messageId, PLAIN);
	const moved = await move(inbox, uid, archive);
	imap.failNext.BODY = new Error("connection lost");

	await assert.rejects(sync(archive), /connection lost/);
	assert.deepEqual(await rows(), [
		{ messageId, mailboxId: inbox.mailboxId, uid },
	]);

	await sync(archive);
	assert.deepEqual(await rows(), [
		{ messageId, mailboxId: archive.mailboxId, uid: moved },
	]);
});

describe("a UIDVALIDITY change", () => {
	const renumber = async () => {
		imap.renumber("INBOX", 777);
		await sync(inbox);
		await sync(inbox);
	};

	it("leaves every mail its row, and a flag change afterwards adds none", async () => {
		const gone = await arrive(
			inbox,
			eml({ Date: DATE, "Message-ID": "<gone@example.com>" }),
		);
		const plain = await arrive(inbox, PLAIN);
		const first = await arrive(inbox, NAMED);
		const second = await arrive(inbox, eml(SHARED, "a longer body"));
		imap.expunge("INBOX", 1);

		await renumber();
		imap.store("INBOX", [3], [MessageSystemFlag.Seen]);
		await sync(inbox);

		assert.deepEqual(
			(await rows()).map(({ messageId, uid }) => [uid, messageId]).sort(),
			[
				[0, gone.messageId],
				[1, plain.messageId],
				[2, first.messageId],
				[3, second.messageId],
			],
		);
		assert.equal(await isRead(first.messageId), false);
		assert.equal(await isRead(second.messageId), true);
		assert.equal(downloads(), 0);
	});

	it("leaves a mail its row while our own move is still bringing it here", async () => {
		const { uid, messageId } = await arrive(archive, NAMED);
		await startMove(messageId, archive, uid, inbox);

		await renumber();

		const row = await store.message.get(messageId);
		assert.equal(row.status, "moving");
		assert.equal(row.uid, uid);
	});

	/** A mail at UID 2 that has UID 1 after the folder is renumbered. */
	const arriveSecond = async (raw = NAMED) => {
		const older = await arrive(
			inbox,
			eml({ "Message-ID": "<old@example.com>" }),
		);
		const mail = await arrive(inbox, raw);
		imap.expunge("INBOX", older.uid);
		return mail;
	};

	it("gives a mail that is being moved away its new UID, and leaves the move pending", async () => {
		const { uid, messageId } = await arriveSecond();
		await startMove(messageId, inbox, uid, archive);

		await renumber();

		const row = await store.message.get(messageId);
		assert.deepEqual(
			[row.status, row.mailboxId, row.uid, row.originalUid],
			["moving", archive.mailboxId, 1, 1],
		);
	});

	it("gives a mail that is being deleted its new UID, and does not list it again", async () => {
		const { messageId } = await arriveSecond();
		await store.message.transitionPlacement(
			messageId,
			{ status: "active" },
			{ status: "deleting" },
		);
		const listed = await store.threadMessage.getByMessageId(
			account.accountConfigId,
			messageId,
		);
		await store.threadMessage.delete(
			account.accountConfigId,
			listed.threadMessageId,
		);

		await renumber();

		const row = await store.message.get(messageId);
		assert.deepEqual([row.status, row.uid], ["deleting", 1]);
		assert.equal(
			await store.threadMessage.findByMessageId(
				account.accountConfigId,
				messageId,
			),
			null,
		);
	});

	it("does not undo a move that starts while it runs", async () => {
		const { uid, messageId } = await arriveSecond();
		beforeNext("renumberUids", () => startMove(messageId, inbox, uid, archive));

		await renumber();

		const row = await store.message.get(messageId);
		assert.deepEqual(
			[row.status, row.mailboxId, row.uid, row.originalUid],
			["moving", archive.mailboxId, 1, 1],
		);
	});

	it("keeps a mail that is being moved away and already left, without a UID", async () => {
		const { uid, messageId } = await arrive(inbox, NAMED);
		await startMove(messageId, inbox, uid, archive);
		imap.expunge("INBOX", uid);

		await renumber();

		const row = await store.message.get(messageId);
		assert.deepEqual([row.status, row.uid], ["moving", 0]);
	});

	it("settles a mail that proves nothing about itself by its content", async () => {
		const kept = await arrive(inbox, PLAIN);
		const other = await arrive(inbox, LOOKALIKE);
		await storeBody(store, storage, account, kept.messageId, PLAIN);
		await storeBody(store, storage, account, other.messageId, LOOKALIKE);
		const [first, second] = imap.messages("INBOX");
		imap.empty("INBOX");
		imap.deliver("INBOX", second.raw, { internalDate: new Date(DATE) });
		imap.deliver("INBOX", first.raw, { internalDate: new Date(DATE) });

		await renumber();

		assert.deepEqual(
			(await rows()).map(({ messageId, uid }) => [uid, messageId]).sort(),
			[
				[1, other.messageId],
				[2, kept.messageId],
			],
		);
	});

	it("keeps the row of a mail that comes back with other content, bound to no mail", async () => {
		const { messageId } = await arrive(inbox, NAMED);
		await storeBody(store, storage, account, messageId, NAMED);
		imap.empty("INBOX");
		const rewritten = imap.deliver("INBOX", eml(SHARED, "rewritten"), {
			uid: 1,
		});

		await renumber();

		assert.equal((await store.message.get(messageId)).uid, 0);
		assert.notEqual(
			(await messageAtUid(store, inbox, rewritten)).messageId,
			messageId,
		);
	});
});
