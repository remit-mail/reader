import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { MessageSystemFlag } from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import { contentHashOf } from "./content-hash.js";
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
		await store.message.transitionPlacement(
			messageId,
			{ status: "active" },
			{
				status: "moving",
				mailboxId: archive.mailboxId,
				originalMailboxId: inbox.mailboxId,
				originalUid: uid,
			},
		);
		await move(inbox, uid, archive);

		await sync(archive);

		assert.deepEqual(await rows(), [
			{ messageId, mailboxId: archive.mailboxId, uid },
		]);
		assert.equal(
			(await store.mailbox.get(account.accountId, archive.mailboxId))
				.highWaterMarkUid,
			1,
		);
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

it("leaves a mail for the next round when its body cannot be downloaded", async () => {
	const { uid, messageId } = await arrive(inbox, PLAIN);
	await storeBody(store, storage, account, messageId, PLAIN);
	const moved = await move(inbox, uid, archive);
	imap.failNext.BODY = new Error("connection lost");

	await sync(archive);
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
		imap.deliver(
			"INBOX",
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
		await store.message.transitionPlacement(
			messageId,
			{ status: "active" },
			{
				status: "moving",
				mailboxId: inbox.mailboxId,
				originalMailboxId: archive.mailboxId,
				originalUid: uid,
			},
		);

		await renumber();

		assert.equal((await store.message.get(messageId)).status, "moving");
	});
});
