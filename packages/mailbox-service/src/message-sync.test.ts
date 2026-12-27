import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import { deriveAddressId, deriveCopyMessageId } from "@remit/data-ports/id";
import {
	MailboxCursorState,
	MessageKeywordFlag,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
	MessageSystemFlag,
} from "@remit/domain-enums";
import type { StorageService } from "@remit/storage-service";
import { ROUND_ADDRESS_BYTES } from "./address-list-bound.js";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
import { FlagPushService } from "./flag-push.js";
import { FlagQueueService } from "./flag-queue.js";
import { MessageMoveService } from "./message-move.js";
import { MessageSyncService, type QueueBodies } from "./message-sync.js";
import { SyncWarningService } from "./sync-warning.js";
import {
	eml,
	type FakeImapConnection,
	FakeImapServer,
} from "./test-helpers/fake-imap.js";
import {
	beforeNext,
	messageAtUid,
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	silentLog,
} from "./test-helpers/test-store.js";

const SPAMMER = eml({
	From: "Pharma Deals <sales@pharma.example>",
	To: "victim@ischen.nl",
	"Message-ID": "<deal@pharma.example>",
});

let store: Store;
let capture: RecordingQueue;
let imap: FakeImapServer;
let connection: FakeImapConnection;
let account: AccountItem;
let inbox: MailboxItem;
let junk: MailboxItem;
let trash: MailboxItem;
let receipts: MailboxItem;
let allMail: MailboxItem;
let logMark: number;
let storage: StorageService;

beforeEach(async () => {
	capture = recordingQueue();
	store = await openStore();
	storage = store.storage();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	junk = await seedMailbox(store, account, "INBOX/Rubbish", {
		specialUse: "Junk",
	});
	trash = await seedMailbox(store, account, "Trash", { specialUse: "Trash" });
	receipts = await seedMailbox(store, account, "Receipts");
	for (const mailbox of [inbox, junk, trash, receipts]) {
		imap.addFolder(mailbox.fullPath);
	}
	connection = imap.connection();
	logMark = 0;
});

afterEach(async () => {
	await store.close();
});

const flagPushService = () =>
	new FlagPushService({
		markerService: store.flagPush,
		queue: capture.fifo,
	});

const syncService = (on = connection) =>
	new MessageSyncService(
		on,
		store.mailbox,
		store.mailboxSpecialUse,
		store.message,
		store.envelope,
		store.address,
		store.threadMessage,
		new SyncWarningService(store.syncWarning),
		storage,
		async () => {},
		silentLog,
		store.flagPush,
		store.messageFlag,
	);

const userMoves = () =>
	new MessageMoveService({
		messageService: store.message,
		mailboxService: store.mailbox,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		threadMessageService: store.threadMessage,
		addressService: store.address,
		queue: capture.fifo,
	});

const flagQueue = () =>
	new FlagQueueService({
		messageFlagService: store.messageFlag,
		messageService: store.message,
		threadMessageService: store.threadMessage,
		markerService: store.flagPush,
		flagPushService: flagPushService(),
	});

const sync = (
	mailbox: MailboxItem,
	batchSize = 50,
	queueBodies: QueueBodies = async () => {},
) =>
	syncService().syncMessages(
		mailbox.mailboxId,
		account.accountId,
		account.accountConfigId,
		queueBodies,
		batchSize,
	);

const settle = async (mailbox: MailboxItem) => {
	for (;;) {
		const result = await sync(mailbox);
		if (!result.hasMore && result.syncedCount === 0) return;
	}
};

const seedAllMail = async () => {
	allMail = await seedMailbox(store, account, "[Gmail]/All Mail", {
		specialUse: "All",
	});
	imap.addFolder(allMail.fullPath);
};

const stored = (mailbox: MailboxItem) =>
	store.mailbox.get(account.accountId, mailbox.mailboxId);

const threadOf = async (messageId: string) =>
	(
		await store.threadMessage.findAllByMessageId(
			account.accountConfigId,
			messageId,
		)
	)[0];

const address = (email: string) =>
	store.address.getAddress(
		account.accountConfigId,
		deriveAddressId(account.accountConfigId, email),
	);

const sent = (verb: "SEARCH" | "FETCH", marker = "") =>
	imap.log
		.slice(logMark)
		.filter((line) => line.startsWith(`${verb} `) && line.includes(marker))
		.length;

const serverMove = async (from: MailboxItem, uid: number, to: MailboxItem) => {
	const otherClient = imap.connection();
	await otherClient.openBox(from.fullPath, false);
	const { uidMap } = await otherClient.moveMessages([uid], to.fullPath);
	const moved = uidMap.get(uid);
	if (moved === undefined) throw new Error(`no uid ${uid} in ${from.fullPath}`);
	return moved;
};

const arrive = async (mailbox: MailboxItem, raw: Buffer = SPAMMER) => {
	const uid = imap.deliver(mailbox.fullPath, raw);
	await sync(mailbox);
	return { uid, message: await messageAtUid(store, mailbox, uid) };
};

describe("harvesting envelope display names", () => {
	const spoofed = eml({
		From: '"matthijs@ischen.nl" <aramirez@secresaludguaviare.gov.co>',
	});

	it("drops a name that is an address the sender does not own, wherever it lands", async () => {
		const { message } = await arrive(inbox, spoofed);

		const sender = await address("aramirez@secresaludguaviare.gov.co");
		assert.equal(sender.displayName ?? "", "");
		assert.equal(
			sender.normalizedCompound,
			"aramirez@secresaludguaviare.gov.co",
		);
		const data = await store.envelope.getMessageData(message.messageId);
		assert.ok(data.envelopeAddress.length > 0);
		for (const entry of data.envelopeAddress) {
			if (entry.normalizedEmail !== "aramirez@secresaludguaviare.gov.co")
				continue;
			assert.equal(entry.displayName ?? "", "");
		}
		const thread = await threadOf(message.messageId);
		assert.equal(thread.fromName, undefined);
		assert.equal(thread.fromEmail, "aramirez@secresaludguaviare.gov.co");
	});

	it("keeps what a name says besides the address it claims", async () => {
		const { message } = await arrive(
			inbox,
			eml({ From: '"Support <matthijs@ischen.nl>" <aramirez@example.gov>' }),
		);

		assert.equal((await threadOf(message.messageId)).fromName, "Support");
		assert.equal(
			(await address("aramirez@example.gov")).displayName,
			"Support",
		);
	});

	it("harvests every envelope role", async () => {
		await arrive(
			inbox,
			eml({
				From: "Someone <from@example.com>",
				To: "Someone <to@example.com>",
				Cc: "Someone <cc@example.com>",
				"Reply-To": "Someone <reply-to@example.com>",
			}),
		);

		for (const email of [
			"from@example.com",
			"to@example.com",
			"cc@example.com",
			"reply-to@example.com",
		]) {
			assert.equal((await address(email)).displayName, "Someone");
		}
	});
});

describe("what a folder says about the senders on its mail", () => {
	it("harvests the senders of ordinary mail as correspondents", async () => {
		await arrive(inbox);

		assert.equal(
			(await address("sales@pharma.example")).flags.junkOnly,
			undefined,
		);
	});

	it("withholds the senders of mail in the appointed Junk folder", async () => {
		const { message } = await arrive(junk);

		assert.equal(
			(await address("sales@pharma.example")).flags.junkOnly?.value,
			true,
		);
		const data = await store.envelope.getMessageData(message.messageId);
		assert.ok(
			data.envelopeAddress.some(
				(entry) => entry.normalizedEmail === "sales@pharma.example",
			),
		);
	});

	it("keeps mail in Trash from deciding either way", async () => {
		await arrive(trash);

		assert.equal(
			(await address("sales@pharma.example")).flags.junkOnly,
			undefined,
		);
	});
});

describe("a message the database already holds, sighted in another folder", () => {
	it("follows another client's move into Junk, with the new folder's UID", async () => {
		const { uid, message } = await arrive(inbox);
		const moved = await serverMove(inbox, uid, junk);

		const result = await sync(junk);

		const row = await store.message.get(message.messageId);
		assert.equal(row.mailboxId, junk.mailboxId);
		assert.equal(row.uid, moved);
		const thread = await threadOf(message.messageId);
		assert.equal(thread.mailboxId, junk.mailboxId);
		assert.equal(thread.uid, moved);
		assert.deepEqual(result.syncedMessageIds, [message.messageId]);
		assert.equal(
			(await address("sales@pharma.example")).flags.junkOnly?.value,
			true,
		);
		assert.deepEqual(
			(await store.message.listAllByMailbox(junk.mailboxId)).map(
				(m) => m.messageId,
			),
			[message.messageId],
		);
	});

	it("follows the rescue back out of Junk and restores the sender", async () => {
		const { uid, message } = await arrive(junk);
		await serverMove(junk, uid, inbox);

		await sync(inbox);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
		assert.equal(
			(await address("sales@pharma.example")).flags.junkOnly,
			undefined,
		);
	});

	it("keeps the listing row listed in Trash and on the way out", async () => {
		imap.condstore = false;
		const { uid, message } = await arrive(inbox);
		const inTrash = await serverMove(inbox, uid, trash);
		await sync(trash);
		const trashed = await threadOf(message.messageId);
		assert.equal(trashed.mailboxId, trash.mailboxId);
		assert.equal(trashed.isDeleted, false);

		await serverMove(trash, inTrash, inbox);
		await sync(inbox);

		assert.equal((await threadOf(message.messageId)).isDeleted, false);
	});

	it("leaves a labelled message in the folder that still holds it", async () => {
		const { message } = await arrive(inbox);
		imap.deliver("Receipts", SPAMMER);

		const result = await sync(receipts);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
		assert.equal(
			(await threadOf(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
		assert.equal(result.cursorStalled, false);
		assert.equal((await stored(receipts)).highWaterMarkUid, 1);
	});

	it("lists a message in every folder that holds it", async () => {
		const { uid, message } = await arrive(inbox);
		const filed = imap.deliver("Receipts", SPAMMER);

		const result = await sync(receipts);

		const { messageId: copyId } = await messageAtUid(store, receipts, filed);
		assert.notEqual(copyId, message.messageId);
		const listing = await threadOf(copyId);
		assert.equal(listing.mailboxId, receipts.mailboxId);
		assert.equal(listing.uid, filed);
		assert.equal(
			listing.threadId,
			(await threadOf(message.messageId)).threadId,
		);
		assert.deepEqual(result.syncedMessageIds, [copyId]);
		assert.equal(
			(await messageAtUid(store, inbox, uid)).messageId,
			message.messageId,
		);
	});

	it("lists a message filed into a folder already on CHANGEDSINCE", async () => {
		const { message } = await arrive(inbox);
		await settle(receipts);
		const filed = imap.deliver("Receipts", SPAMMER);

		await sync(receipts);

		assert.notEqual(
			(await messageAtUid(store, receipts, filed)).messageId,
			message.messageId,
		);
		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
	});

	it("keeps one row for a message under a second Gmail label", async () => {
		await seedAllMail();
		const { message } = await arrive(inbox);
		imap.deliver("Receipts", SPAMMER);

		await sync(receipts);

		assert.deepEqual(
			await store.message.listAllByMailbox(receipts.mailboxId),
			[],
		);
		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
		assert.equal((await stored(receipts)).highWaterMarkUid, 1);
	});

	it("follows a move made by copy and \\Deleted, with no copy row", async () => {
		const { uid, message } = await arrive(inbox);
		const filed = imap.deliver("Receipts", SPAMMER);
		imap.store("INBOX", [uid], ["\\Deleted"]);

		await sync(receipts);

		const row = await store.message.get(message.messageId);
		assert.equal(row.mailboxId, receipts.mailboxId);
		assert.equal(row.uid, filed);
		assert.equal(
			(await store.message.listAllByMailbox(receipts.mailboxId)).length,
			1,
		);
	});

	it("holds the watermark when the folder it came from cannot be asked", async () => {
		const { uid, message } = await arrive(inbox);
		await serverMove(inbox, uid, junk);
		imap.removeFolder("INBOX");

		await sync(junk);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
		assert.equal((await stored(junk)).highWaterMarkUid, 0);
	});

	it("declines a sighting in a folder that copies every message", async () => {
		await seedAllMail();
		const { message } = await arrive(inbox);
		imap.deliver("[Gmail]/All Mail", SPAMMER);

		await sync(allMail);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
	});

	it("declines a sighting of a copy the user put in that folder", async () => {
		const { message } = await arrive(inbox);
		await userMoves().copyMessage(
			account.accountConfigId,
			message.messageId,
			junk.mailboxId,
			account.accountId,
		);
		const copied = imap.deliver("INBOX/Rubbish", SPAMMER);
		await store.message.updateUid(
			deriveCopyMessageId(message.messageId, junk.mailboxId),
			copied,
			junk.mailboxId,
		);

		await sync(junk);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			inbox.mailboxId,
		);
	});

	it("follows another client's move into a folder already on CHANGEDSINCE", async () => {
		const { uid, message } = await arrive(inbox);
		await settle(junk);
		await serverMove(inbox, uid, junk);

		await sync(junk);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			junk.mailboxId,
		);
	});

	it("holds a row whose own move has not settled", async () => {
		const { uid, message } = await arrive(inbox);
		await userMoves().moveMessage(
			account.accountConfigId,
			message.messageId,
			receipts.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);
		await serverMove(inbox, uid, junk);

		await sync(junk);

		const row = await store.message.get(message.messageId);
		assert.equal(row.mailboxId, receipts.mailboxId);
		assert.equal(row.status, "moving");
		assert.equal((await stored(junk)).highWaterMarkUid, 0);
	});
});

describe("a sighting that is out of date by the time it is applied", () => {
	/** Runs `change` once, right after the round has fetched from the folder. */
	const afterFetch = (change: () => Promise<void>) => {
		const { fetchMessages } = connection;
		connection.fetchMessages = async (uids) => {
			const rows = await fetchMessages(uids);
			connection.fetchMessages = fetchMessages;
			await change();
			return rows;
		};
	};

	/** A message both folders have synced, with a change the inbox has not seen. */
	const changedInInbox = async () => {
		const { uid, message } = await arrive(inbox);
		await settle(inbox);
		await settle(receipts);
		imap.store("INBOX", [uid], [MessageSystemFlag.Seen]);
		return { uid, messageId: message.messageId };
	};

	const userMovesToReceipts = (messageId: string) =>
		userMoves().moveMessages(
			account.accountConfigId,
			[messageId],
			receipts.mailboxId,
			account.accountId,
		);

	const settleMove = (messageId: string, filed: number) =>
		store.message.updateUid(messageId, filed, receipts.mailboxId);

	const rowsOf = async (mailbox: MailboxItem) =>
		(await store.message.listAllByMailbox(mailbox.mailboxId)).map(
			({ messageId, uid }) => ({ messageId, uid }),
		);

	for (const settled of [true, false]) {
		it(`keeps the flags the destination synced after a move that has ${settled ? "" : "not "}settled`, async () => {
			const { uid, messageId } = await changedInInbox();
			let filed = 0;
			afterFetch(async () => {
				await userMovesToReceipts(messageId);
				filed = await serverMove(inbox, uid, receipts);
				if (settled) await settleMove(messageId, filed);
				imap.store("Receipts", [filed], [MessageSystemFlag.Flagged]);
				await syncService(imap.connection()).syncMessages(
					receipts.mailboxId,
					account.accountId,
					account.accountConfigId,
					async () => {},
				);
			});

			const result = await sync(inbox);

			assert.equal((await threadOf(messageId)).isRead, false);
			assert.deepEqual(await rowsOf(inbox), []);
			assert.equal(result.cursorStalled, false);
			// A row in flight binds to nothing, so its star comes after the move.
			if (!settled) {
				await settleMove(messageId, filed);
				await sync(receipts);
			}
			const thread = await threadOf(messageId);
			assert.equal(thread.isRead, false);
			assert.equal(thread.hasStars, true);
		});
	}

	/** The mail is in Receipts, starred and unread, and the sync of that folder saw it. */
	const starInReceipts = async (filed: number) => {
		imap.store("Receipts", [filed], [MessageSystemFlag.Flagged]);
		await syncService(imap.connection()).syncMessages(
			receipts.mailboxId,
			account.accountId,
			account.accountConfigId,
			async () => {},
		);
	};

	const assertStarredAndUnread = async (messageId: string) => {
		const thread = await threadOf(messageId);
		assert.equal(thread.hasStars, true);
		assert.equal(thread.isRead, false);
		assert.deepEqual(
			(await store.messageFlag.getFlags(messageId)).map(
				({ flagName }) => flagName,
			),
			[MessageSystemFlag.Flagged],
		);
	};

	it("keeps the star of a mail that another app moved and starred right before the write", async () => {
		const { uid, messageId } = await changedInInbox();
		beforeNext(store.threadMessage, "findByMessageId", async () =>
			starInReceipts(await serverMove(inbox, uid, receipts)),
		);

		await sync(inbox);

		await assertStarredAndUnread(messageId);
		await sync(inbox);
		assert.equal((await sync(inbox)).cursorStalled, false);
		await assertStarredAndUnread(messageId);
	});

	it("keeps the star when the user's move settles right before the write, at the same number", async () => {
		const { uid, messageId } = await changedInInbox();
		await userMovesToReceipts(messageId);
		beforeNext(store.threadMessage, "findByMessageId", async () => {
			const filed = await serverMove(inbox, uid, receipts);
			assert.equal(filed, uid);
			await settleMove(messageId, filed);
			await starInReceipts(filed);
		});

		await sync(inbox);

		await assertStarredAndUnread(messageId);
	});

	it("still brings a change that it held back for a move that then failed", async () => {
		const { uid, messageId } = await changedInInbox();
		beforeNext(store.threadMessage, "findByMessageId", () =>
			userMovesToReceipts(messageId),
		);
		await sync(inbox);
		assert.equal((await threadOf(messageId)).isRead, false);

		await store.message.updateUid(messageId, uid, inbox.mailboxId);
		await sync(inbox);

		assert.equal((await threadOf(messageId)).isRead, true);
	});

	it("takes no other mail at a reused uid for the message that moved", async () => {
		const { uid, messageId } = await changedInInbox();
		const before = await stored(inbox);
		afterFetch(async () => {
			await userMovesToReceipts(messageId);
			await settleMove(messageId, await serverMove(inbox, uid, receipts));
			imap.setUidValidity("INBOX", 99);
			imap.deliver("INBOX", eml({ "Message-ID": "<other@example.com>" }), {
				uid,
			});
		});

		await assert.rejects(sync(inbox), /was recreated while a sync round ran/);

		assert.deepEqual(await rowsOf(inbox), []);
		assert.equal((await threadOf(messageId)).isRead, false);
		assert.equal((await stored(inbox)).highestModseq, before.highestModseq);

		await sync(inbox);
		await settle(inbox);

		const listed = await rowsOf(inbox);
		assert.deepEqual(
			listed.map((row) => row.uid),
			[uid],
		);
		assert.notEqual(
			listed[0].messageId,
			deriveCopyMessageId(messageId, inbox.mailboxId),
		);
	});

	it("adds no copy of a message moved by copy and \\Deleted", async () => {
		const { uid, messageId } = await changedInInbox();
		afterFetch(async () => {
			await userMovesToReceipts(messageId);
			await settleMove(messageId, imap.deliver("Receipts", SPAMMER));
			imap.store("INBOX", [uid], [MessageSystemFlag.Deleted]);
		});

		const result = await sync(inbox);

		assert.deepEqual(await rowsOf(inbox), []);
		assert.equal((await threadOf(messageId)).isRead, false);
		assert.equal(result.cursorStalled, false);
	});

	it("lists only the delivery that stayed when two share a Message-ID", async () => {
		const { uid, messageId } = await changedInInbox();
		const stayed = imap.deliver("INBOX", SPAMMER);
		afterFetch(async () => {
			await userMovesToReceipts(messageId);
			await settleMove(messageId, await serverMove(inbox, uid, receipts));
		});

		const result = await sync(inbox);

		const listed = await rowsOf(inbox);
		assert.deepEqual(
			listed.map((row) => row.uid),
			[stayed],
		);
		assert.notEqual(listed[0].messageId, messageId);
		assert.equal((await threadOf(messageId)).isRead, false);
		assert.equal(result.cursorStalled, false);
	});

	it("passes a change of a message that left before it was fetched", async () => {
		const { uid } = await changedInInbox();
		const { fetchChangedSince } = connection;
		connection.fetchChangedSince = async (modseq) => {
			const changed = await fetchChangedSince(modseq);
			await serverMove(inbox, uid, receipts);
			return changed;
		};

		const result = await sync(inbox);

		assert.equal(result.cursorStalled, false);
	});

	it("holds a change of a message the fetch dropped, then applies it", async () => {
		const { uid, messageId } = await changedInInbox();
		const before = await stored(inbox);
		const { fetchMessages } = connection;
		connection.fetchMessages = async (uids) => {
			connection.fetchMessages = fetchMessages;
			return (await fetchMessages(uids)).filter((row) => row.uid !== uid);
		};

		await sync(inbox);

		assert.equal((await stored(inbox)).highestModseq, before.highestModseq);

		await sync(inbox);

		assert.equal((await threadOf(messageId)).isRead, true);
	});

	it("does not point a row at a folder the message has moved on from", async () => {
		imap.condstore = false;
		const { uid, message } = await arrive(receipts);
		const passing = await serverMove(receipts, uid, inbox);
		afterFetch(async () => {
			await serverMove(inbox, passing, junk);
		});

		await sync(inbox);

		assert.deepEqual(await rowsOf(inbox), []);
		assert.equal((await stored(inbox)).highWaterMarkUid, passing);

		await sync(junk);

		assert.equal(
			(await store.message.get(message.messageId)).mailboxId,
			junk.mailboxId,
		);
	});

	it("keeps a structure repair queued for a message that moved meanwhile", async () => {
		const { uid, message } = await arrive(inbox);
		await settle(receipts);
		store.queueStructureRefetch(message.messageId);
		afterFetch(async () => {
			await userMovesToReceipts(message.messageId);
			await settleMove(
				message.messageId,
				await serverMove(inbox, uid, receipts),
			);
		});

		await sync(inbox);
		assert.deepEqual(await store.envelope.listStructureRefetchMailboxIds(), [
			receipts.mailboxId,
		]);

		await sync(receipts);
		assert.deepEqual(await store.envelope.listStructureRefetchMailboxIds(), []);
	});

	describe("in a folder recreated meanwhile", () => {
		const recreateInbox = async (messageId: string, uid: number) => {
			await userMovesToReceipts(messageId);
			await settleMove(messageId, await serverMove(inbox, uid, receipts));
			imap.setUidValidity("INBOX", 99);
		};

		const assertNothingSaved = async (before: MailboxItem) => {
			assert.deepEqual(await rowsOf(inbox), []);
			const after = await stored(inbox);
			assert.equal(after.highWaterMarkUid, before.highWaterMarkUid);
			assert.equal(after.highestModseq, before.highestModseq);
		};

		it("saves nothing of a round that also holds an ordinary new mail", async () => {
			const { uid, messageId } = await changedInInbox();
			imap.deliver("INBOX", eml({ "Message-ID": "<new@example.com>" }));
			const before = await stored(inbox);
			afterFetch(() => recreateInbox(messageId, uid));

			await assert.rejects(sync(inbox), /was recreated while a sync round ran/);

			await assertNothingSaved(before);
		});

		it("saves nothing when the structure repair is what finds it", async () => {
			const { uid, messageId } = await changedInInbox();
			imap.deliver("INBOX", eml({ "Message-ID": "<new@example.com>" }));
			const before = await stored(inbox);
			store.queueStructureRefetch(messageId);
			logMark = imap.log.length;
			afterFetch(() => recreateInbox(messageId, uid));

			await assert.rejects(sync(inbox), /was recreated while a sync round ran/);

			await assertNothingSaved(before);
			assert.equal(sent("FETCH", "CHANGEDSINCE"), 0);
			assert.deepEqual(await store.envelope.listStructureRefetchMailboxIds(), [
				receipts.mailboxId,
			]);
		});
	});
});

it("stores the flags a mail has when it first syncs", async () => {
	const flags = [
		MessageSystemFlag.Seen,
		MessageSystemFlag.Flagged,
		MessageKeywordFlag.NotJunk,
	];
	const uid = imap.deliver(
		"INBOX",
		eml({ "Message-ID": "<read@example.com>" }),
		{
			flags,
		},
	);

	await settle(inbox);

	const { messageId } = await messageAtUid(store, inbox, uid);
	assert.deepEqual(
		(await store.messageFlag.getFlags(messageId))
			.map((flag) => flag.flagName)
			.sort(),
		[...flags].sort(),
	);
});

describe("CHANGEDSINCE picks up what another client changed", () => {
	const seeded = async (count = 1) => {
		const uids: number[] = [];
		for (let i = 0; i < count; i++) {
			uids.push(
				imap.deliver("INBOX", eml({ "Message-ID": `<m${i}@example.com>` })),
			);
		}
		await settle(inbox);
		logMark = imap.log.length;
		const messages = await Promise.all(
			uids.map((uid) => messageAtUid(store, inbox, uid)),
		);
		return { uids, messages };
	};

	it("applies a read-state change without enumerating the folder", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		imap.store("INBOX", [uid], [MessageSystemFlag.Seen]);

		await sync(inbox);

		assert.equal(sent("SEARCH"), 0);
		assert.equal((await threadOf(message.messageId)).isRead, true);
		assert.ok(
			await store.messageFlag.hasFlag(
				message.messageId,
				MessageSystemFlag.Seen,
			),
		);
	});

	it("stars with the default colour and unstars clearing it", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		imap.store("INBOX", [uid], [MessageSystemFlag.Flagged]);
		await sync(inbox);
		let thread = await threadOf(message.messageId);
		assert.equal(thread.hasStars, true);
		assert.equal(thread.star, "yellow");

		imap.store("INBOX", [uid], []);
		await sync(inbox);

		thread = await threadOf(message.messageId);
		assert.equal(thread.hasStars, false);
		assert.equal(thread.star, "none");
		assert.equal(
			await store.messageFlag.hasFlag(
				message.messageId,
				MessageSystemFlag.Flagged,
			),
			false,
		);
	});

	it("keeps a colour the user chose when the server re-flags", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		await flagQueue().updateFlags(
			account.accountConfigId,
			message.messageId,
			account.accountId,
			{ isStarred: false, starColor: "purple" },
		);
		imap.store("INBOX", [uid], [MessageSystemFlag.Flagged]);

		await sync(inbox);

		assert.equal((await threadOf(message.messageId)).star, "purple");
	});

	it("leaves a field alone while the user's flip is still owed to the server", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		const flags = new FlagQueueService({
			messageFlagService: store.messageFlag,
			messageService: store.message,
			threadMessageService: store.threadMessage,
			markerService: store.flagPush,
			flagPushService: flagPushService(),
		});
		await flags.markAsRead(
			account.accountConfigId,
			message.messageId,
			account.accountId,
		);
		imap.store("INBOX", [uid], [MessageSystemFlag.Flagged]);

		await sync(inbox);

		const thread = await threadOf(message.messageId);
		assert.equal(thread.isRead, true);
		assert.equal(thread.hasStars, true);
	});

	it("leaves the user's next flip a real flip", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		imap.store("INBOX", [uid], [MessageSystemFlag.Seen]);
		await sync(inbox);

		await new FlagQueueService({
			messageFlagService: store.messageFlag,
			messageService: store.message,
			threadMessageService: store.threadMessage,
			markerService: store.flagPush,
			flagPushService: flagPushService(),
		}).markAsUnread(
			account.accountConfigId,
			message.messageId,
			account.accountId,
		);

		assert.equal(
			(await store.flagPush.find(message.messageId, MessageSystemFlag.Seen))
				?.operation,
			"remove",
		);
		assert.equal((await threadOf(message.messageId)).isRead, false);
	});

	it("mirrors $Junk and $NotJunk as message state, never as sender standing", async () => {
		const {
			uids: [first, second],
			messages: [junked, cleared],
		} = await seeded(2);
		const before = await address("sender@example.com");
		imap.store("INBOX", [first], [MessageKeywordFlag.Junk]);
		imap.store("INBOX", [second], [MessageKeywordFlag.NotJunk]);

		await sync(inbox);

		assert.ok(
			await store.messageFlag.hasFlag(
				junked.messageId,
				MessageKeywordFlag.Junk,
			),
		);
		assert.ok(
			await store.messageFlag.hasFlag(
				cleared.messageId,
				MessageKeywordFlag.NotJunk,
			),
		);
		assert.deepEqual((await address("sender@example.com")).flags, before.flags);
	});

	it("discovers new mail and hands it to body sync", async () => {
		await seeded();
		const uid = imap.deliver(
			"INBOX",
			eml({ "Message-ID": "<new@example.com>" }),
		);

		const queued: number[] = [];
		await sync(inbox, 50, async (messages) => {
			queued.push(...messages.map((message) => message.uid));
		});

		assert.equal(sent("SEARCH"), 0);
		assert.deepEqual(queued, [uid]);
		assert.equal((await stored(inbox)).highWaterMarkUid, uid);
		assert.equal(
			(await stored(inbox)).highestModseq,
			imap.highestModseq("INBOX").toString(),
		);
	});

	it("queues no body job for a mail that a permanent delete took off the list", async () => {
		const {
			uids: [uid],
			messages: [message],
		} = await seeded();
		await store.message.transitionPlacement(
			message.messageId,
			{},
			{ status: MessageStatus.deleting },
		);
		await store.threadMessage.deleteMany([await threadOf(message.messageId)]);
		imap.store("INBOX", [uid], [MessageSystemFlag.Seen]);

		const queued: number[] = [];
		await sync(inbox, 50, async (messages) => {
			queued.push(...messages.map((row) => row.uid));
		});

		assert.deepEqual(queued, []);
	});

	it("moves no watermark when the fetch dropped a row, then applies it", async () => {
		await seeded();
		const before = await stored(inbox);
		const [dropped, usable] = ["dropped", "usable"].map((id) =>
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` })),
		);
		imap.dropsFromNextFetch.add(dropped);

		await sync(inbox);

		const held = await stored(inbox);
		assert.equal(held.highestModseq, before.highestModseq);
		assert.equal(held.highWaterMarkUid, before.highWaterMarkUid);

		await settle(inbox);

		const uids = (await store.message.listAllByMailbox(inbox.mailboxId)).map(
			(row) => row.uid,
		);
		assert.ok(uids.includes(dropped) && uids.includes(usable));
	});

	it("splits one bulk change across rounds without losing its tail", async () => {
		const { uids, messages } = await seeded(60);
		imap.store("INBOX", uids, [MessageSystemFlag.Seen]);

		const first = await sync(inbox, 50);
		assert.equal(first.hasMore, true);
		imap.store("INBOX", uids, [
			MessageSystemFlag.Seen,
			MessageSystemFlag.Flagged,
		]);
		await settle(inbox);

		for (const message of messages) {
			const thread = await threadOf(message.messageId);
			assert.equal(thread.isRead, true);
			assert.equal(thread.hasStars, true);
		}
		assert.equal(
			(await stored(inbox)).highestModseq,
			imap.highestModseq("INBOX").toString(),
		);
	});
});

describe("a round full of addresses", () => {
	const PEOPLE = ["dana", "erin", "frank"];

	for (const path of ["lists the folder", "applies changes"] as const) {
		it(`leaves the rest to the next one when it ${path}, with every address`, async () => {
			imap.condstore = path === "applies changes";
			await arrive(inbox);
			await settle(inbox);
			const uids = [1, 2, 3].map((index) =>
				imap.deliver("INBOX", eml({ "Message-ID": `<m${index}@example.com>` })),
			);
			const { fetchMessages } = connection;
			// Two of these fill a round.
			const name = "n".repeat(ROUND_ADDRESS_BYTES / 7);
			connection.fetchMessages = async (asked) =>
				(await fetchMessages(asked)).map((row) => ({
					...row,
					envelope: row.envelope && {
						...row.envelope,
						cc: PEOPLE.map((mailbox) => ({
							name,
							mailbox,
							host: "example.com",
						})),
					},
				}));

			const first = await sync(inbox);
			const second = await sync(inbox);

			assert.deepEqual(
				[first, second].map(({ syncedCount, hasMore }) => ({
					syncedCount,
					hasMore,
				})),
				[
					{ syncedCount: 2, hasMore: true },
					{ syncedCount: 1, hasMore: false },
				],
			);
			for (const uid of uids) {
				const { messageId } = await messageAtUid(store, inbox, uid);
				const { envelopeAddress } =
					await store.envelope.getMessageData(messageId);
				for (const person of PEOPLE) {
					assert.ok(
						envelopeAddress.some(
							(entry) => entry.normalizedEmail === `${person}@example.com`,
						),
					);
				}
			}
		});
	}
});

describe("a server without CONDSTORE", () => {
	it("enumerates every round and never seeds a mod-sequence", async () => {
		imap.condstore = false;
		imap.deliver("INBOX", eml({}));
		await settle(inbox);

		await sync(inbox);

		assert.equal(sent("FETCH", "CHANGEDSINCE"), 0);
		assert.ok(sent("SEARCH") > 0);
		assert.equal((await stored(inbox)).highestModseq, "0");
	});

	it("seeds the mod-sequence only once enumeration has nothing left", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<a@example.com>" }));
		imap.deliver("INBOX", eml({ "Message-ID": "<b@example.com>" }));

		await sync(inbox, 1);
		assert.equal((await stored(inbox)).highestModseq, "0");

		await settle(inbox);
		assert.equal(
			(await stored(inbox)).highestModseq,
			imap.highestModseq("INBOX").toString(),
		);
	});
});

describe("a UIDVALIDITY change", () => {
	it("trips the cursor, then rebuilds on the new axis and reseeds", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<a@example.com>" }));
		await settle(inbox);
		imap.renumber("INBOX", 777);

		const tripped = await sync(inbox);
		assert.deepEqual(tripped.syncedMessageIds, []);
		assert.equal(
			(await stored(inbox)).cursorState,
			MailboxCursorState.cursor_invalid,
		);

		await sync(inbox);

		const rebuilt = await stored(inbox);
		assert.equal(rebuilt.cursorState, MailboxCursorState.normal);
		assert.equal(rebuilt.uidValidity, 777);
		assert.equal(rebuilt.highestModseq, imap.highestModseq("INBOX").toString());
	});

	it("stores the new UIDVALIDITY when a rebuild ends, also one that was cut off before", async () => {
		for (const id of ["a", "b", "c"]) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
		}
		await settle(inbox);
		const { uidValidity } = await stored(inbox);
		imap.expunge("INBOX", 1);
		imap.renumber("INBOX", 777);
		await sync(inbox);
		const { renumberUids } = store.message;
		store.message.renumberUids = async (mailboxId, rows) => {
			store.message.renumberUids = renumberUids;
			await store.message.renumberUids(mailboxId, rows.slice(0, 1));
			throw new Error("cut off");
		};

		await assert.rejects(sync(inbox), /cut off/);
		const cutOff = await stored(inbox);
		assert.equal(cutOff.cursorState, MailboxCursorState.rebuilding);
		assert.equal(cutOff.uidValidity, uidValidity);

		await sync(inbox);
		const rebuilt = await stored(inbox);
		assert.equal(rebuilt.cursorState, MailboxCursorState.normal);
		assert.equal(rebuilt.uidValidity, 777);
		assert.deepEqual(
			(await store.message.listAllByMailbox(inbox.mailboxId)).map(
				({ uid }) => uid,
			),
			[0, ...imap.uids("INBOX")],
		);
	});

	it("gives every row its new UID in a folder longer than a page", async () => {
		for (let n = 0; n <= 101; n += 1) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${n}@example.com>` }));
		}
		await settle(inbox);
		imap.expunge("INBOX", 1);
		imap.renumber("INBOX", 777);

		await sync(inbox);
		await sync(inbox);

		assert.deepEqual(
			(await store.message.listAllByMailbox(inbox.mailboxId)).map(
				(row) => row.uid,
			),
			[0, ...imap.uids("INBOX")],
		);
	});

	it("tells two rows that look the same from the only one of its kind, also after a stop halfway", async () => {
		const twin = eml({ "Message-ID": "<twin@example.com>" });
		const internalDate = new Date(1_700_000_000_000);
		imap.deliver("INBOX", twin, { internalDate });
		imap.deliver("INBOX", twin, { internalDate });
		await settle(inbox);
		const [first, second] = await store.message.listAllByMailbox(
			inbox.mailboxId,
		);
		assert.ok(first && second);
		imap.expunge("INBOX", 1);
		imap.renumber("INBOX", 777);
		await store.message.renumberUids(inbox.mailboxId, [
			{ messageId: first.messageId, uid: 1, newUid: 0 },
		]);
		await store.mailbox.update(account.accountId, inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await sync(inbox);

		assert.equal((await stored(inbox)).cursorState, MailboxCursorState.normal);
		const [row] = await store.message.get([second.messageId]);
		assert.equal(row?.uid, 0);
	});

	it("lists a mail again whose row had lost its place in the list", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<a@example.com>" }));
		await settle(inbox);
		const { messageId } = await messageAtUid(store, inbox, 1);
		const { accountConfigId } = account;
		const listing = await store.threadMessage.findByMessageId(
			accountConfigId,
			messageId,
		);
		assert.ok(listing);
		await store.threadMessage.delete(accountConfigId, listing.threadMessageId);
		imap.renumber("INBOX", 777);

		await sync(inbox);
		await settle(inbox);

		assert.ok(
			await store.threadMessage.findByMessageId(accountConfigId, messageId),
		);
	});

	it("settles a row that a move gave back without a UID, also when the folder is rebuilt", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<a@example.com>" }));
		await settle(inbox);
		const { messageId } = await messageAtUid(store, inbox, 1);
		await store.message.transitionPlacement(
			messageId,
			{ uid: 1 },
			{
				uid: 0,
				syncStatus: MessageSyncStatus.abandoned,
				abandonedMutation: MessageMutation.move,
			},
		);
		imap.renumber("INBOX", 777);

		await sync(inbox);
		await settle(inbox);

		const row = await messageAtUid(store, inbox, 1);
		assert.equal(row.messageId, messageId);
		assert.equal(row.syncStatus, MessageSyncStatus.synced);
		assert.equal(row.abandonedMutation, MessageMutation.none);
	});

	it("keeps the row of a mail that the rebuild's list left out, and gives it its UID", async () => {
		for (const id of ["a", "b", "c"]) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
		}
		await settle(inbox);
		const { messageId } = await messageAtUid(store, inbox, 2);
		await store.mailbox.update(account.accountId, inbox.mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});
		const { search } = connection;
		connection.search = async (criteria) => {
			connection.search = search;
			return (await search(criteria)).filter((uid) => uid !== 2);
		};

		assert.equal((await sync(inbox)).hasMore, true);
		await settle(inbox);

		assert.equal((await messageAtUid(store, inbox, 2)).messageId, messageId);
	});

	it("leaves a folder's missing rows to the rounds after the rebuild", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<kept@example.com>" }));
		await settle(inbox);
		for (const id of ["a", "b", "c", "d", "e"]) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
		}
		await store.mailbox.update(account.accountId, inbox.mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});

		const first = await sync(inbox, 2);

		assert.equal(first.syncedCount, 0);
		assert.equal(first.hasMore, true);
		assert.equal((await stored(inbox)).highestModseq, "0");
		assert.equal((await sync(inbox, 2)).syncedCount, 2);

		await settle(inbox);

		const rows = await store.message.listAllByMailbox(inbox.mailboxId);
		assert.equal(rows.length, 6);
		assert.equal(
			(await stored(inbox)).highestModseq,
			imap.highestModseq("INBOX").toString(),
		);
	});

	it("queues no body job for a mail whose body is stored when it lists the folder again", async () => {
		imap.deliver("INBOX", eml({ "Message-ID": "<kept@example.com>" }));
		await settle(inbox);
		const kept = await messageAtUid(store, inbox, 1);
		await store.message.update(kept.messageId, { bodyStorageKey: "stored" });
		imap.renumber("INBOX", 777);
		const arrived = imap.deliver(
			"INBOX",
			eml({ "Message-ID": "<new@example.com>" }),
		);

		const queued: number[] = [];
		for (let round = 0; round < 4; round += 1) {
			await sync(inbox, 50, async (messages) => {
				queued.push(...messages.map((message) => message.uid));
			});
		}

		assert.deepEqual(queued, [arrived]);
	});

	it("returns a very large folder to normal", async () => {
		await store.mailbox.update(account.accountId, inbox.mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});
		connection.search = async () =>
			Array.from({ length: 300_000 }, (_, index) => index + 1);
		const fetch = connection.fetchEnvelopeSnapshots;
		let largest = 0;
		connection.fetchEnvelopeSnapshots = async (uids) => {
			largest = Math.max(largest, uids.length);
			return fetch(uids);
		};

		await sync(inbox);

		assert.equal(largest, ENVELOPES_PER_FETCH);
		const rebuilt = await stored(inbox);
		assert.equal(rebuilt.cursorState, MailboxCursorState.normal);
		assert.equal(rebuilt.highWaterMarkUid, 300_000);
		assert.equal(rebuilt.lastSyncUid, 300_001);
	});

	it("gives mails that share a UID their own again after the update", async () => {
		for (const folder of [inbox, receipts]) {
			for (const Subject of ["a", "b"]) {
				imap.deliver(
					folder.fullPath,
					eml({ Subject, Date: "Tue, 14 Nov 2023 22:13:20 +0000" }),
				);
			}
			await settle(folder);
		}
		const [a, b] = await store.message.listAllByMailbox(inbox.mailboxId);
		assert.ok(a && b);
		await store.message.renumberUids(inbox.mailboxId, [
			{ messageId: a.messageId, uid: 1, newUid: 2 },
		]);
		await userMoves().moveMessage(
			account.accountConfigId,
			a.messageId,
			receipts.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);

		store.runMailMigration(
			"20261226201710_rebuild_cursor_of_folders_with_shared_uid",
		);
		assert.equal(
			(await stored(receipts)).cursorState,
			MailboxCursorState.cursor_invalid,
		);
		await sync(inbox);

		assert.equal((await stored(inbox)).cursorState, MailboxCursorState.normal);
		const uidOf = async ({ messageId }: { messageId: string }) =>
			(await store.message.get([messageId]))[0]?.uid;
		assert.deepEqual([await uidOf(a), await uidOf(b)], [1, 2]);
	});

	it("lists a mail the rebuild's snapshot missed", async () => {
		for (const id of ["a", "b", "c"]) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
		}
		await settle(inbox);
		imap.renumber("INBOX", 777);
		const arrived = imap.deliver(
			"INBOX",
			eml({ "Message-ID": "<d@example.com>" }),
		);
		await sync(inbox);
		const snapshot = connection.fetchEnvelopeSnapshots;
		connection.fetchEnvelopeSnapshots = async (uids) =>
			(await snapshot(uids)).filter((row) => row.uid !== arrived);

		await sync(inbox);
		assert.equal((await stored(inbox)).highestModseq, "0");
		await settle(inbox);

		const uids = (await store.message.listAllByMailbox(inbox.mailboxId)).map(
			(row) => row.uid,
		);
		assert.deepEqual(uids, imap.uids("INBOX"));
	});
});

describe("a FETCH that leaves a UID unaccounted for", () => {
	it("holds the watermark below a row the FETCH dropped", async () => {
		for (const id of ["a", "b", "c"]) {
			imap.deliver("INBOX", eml({ "Message-ID": `<${id}@example.com>` }));
		}
		const fetch = connection.fetchMessages;
		connection.fetchMessages = async (uids) =>
			(await fetch(uids)).filter((row) => row.uid !== 2);

		await sync(inbox);

		const mailbox = await stored(inbox);
		assert.equal(mailbox.highWaterMarkUid, 1);
		assert.equal(mailbox.highestModseq, "0");
	});

	it("holds a row with no ENVELOPE for retry rather than setting it aside", async () => {
		imap.deliver("INBOX", eml({}));
		const fetch = connection.fetchMessages;
		connection.fetchMessages = async (uids) =>
			(await fetch(uids)).map((row) => ({ ...row, envelope: undefined }));

		const result = await sync(inbox);

		assert.equal(result.syncedCount, 0);
		assert.equal((await stored(inbox)).highWaterMarkUid, 0);
		assert.deepEqual(
			await store.quarantine.listByAccountConfigId(account.accountConfigId),
			[],
		);
	});
});
