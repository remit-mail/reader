import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	AccountItem,
	CreateMessageInput,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { composeFolderRoleAppointmentName } from "@remit/data-ports/folder-role";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	CanonicalMailboxRole,
	SenderOverride,
	SenderTrust,
} from "@remit/domain-enums";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	beforeNext,
	moverFor,
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "./test-helpers/test-store.js";
import {
	NoTrashMailboxError,
	StaleTrashAppointmentError,
	TrashService,
	UnconfirmedTrashMailboxError,
} from "./trash.js";

type TrashSetup = "flagged" | "proposed" | "none" | "appointed" | "stale";

let store: Store;
let capture: RecordingQueue;
let queue: RecordedMessage[];
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let archive: MailboxItem;
let junk: MailboxItem;
let trash: MailboxItem | undefined;

beforeEach(async () => {
	capture = recordingQueue();
	queue = capture.sent;
	store = await openStore();
	imap = new FakeImapServer();
});

afterEach(async () => {
	await store.close();
});

const appoint = (mailboxId: string) =>
	store.accountSetting.upsert({
		accountConfigId: account.accountConfigId,
		name: composeFolderRoleAppointmentName(
			account.accountId,
			CanonicalMailboxRole.Trash,
		),
		value: { kind: "String", value: mailboxId },
	});

const world = async (setup: TrashSetup = "flagged") => {
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	archive = await seedMailbox(store, account, "Archive");
	junk = await seedMailbox(store, account, "Junk", { specialUse: "Junk" });
	trash = undefined;
	if (setup === "flagged" || setup === "stale") {
		trash = await seedMailbox(store, account, "INBOX/Trash", {
			specialUse: "Trash",
		});
	}
	if (setup === "proposed") {
		trash = await seedMailbox(store, account, "Trash");
		await seedMailbox(store, account, "INBOX/Prullenbak");
	}
	if (setup === "appointed") {
		await seedMailbox(store, account, "Deleted");
		trash = await seedMailbox(store, account, "Bin");
		await appoint(trash.mailboxId);
	}
	if (setup === "stale") {
		await appoint("mbx-appointed-and-gone");
	}
	for (const mailbox of await store.mailbox.listAllByAccount(
		account.accountId,
	)) {
		imap.addFolder(mailbox.fullPath);
	}
};

const config = () => ({
	messageService: store.message,
	mailboxService: store.mailbox,
	mailboxSpecialUseService: store.mailboxSpecialUse,
	threadMessageService: store.threadMessage,
	addressService: store.address,
	queue: capture.fifo,
	moveSettleTimeoutMs: 200,
	moveSettlePollMs: 10,
});
const deletes = () => new TrashService(config());

const rowIn = async (
	mailbox: MailboxItem,
	uid: number,
	message: Partial<CreateMessageInput> = {},
) =>
	(await seedMessage(store, account, mailbox, uid, { message })).message
		.messageId;

const row = (messageId: string) => store.message.get(messageId);

const listing = (messageId: string) =>
	store.threadMessage.findByMessageId(account.accountConfigId, messageId);

/** Through the connection the repositories use: the store hands out no other. */
const dropSearchTable = () => {
	const { db } = store.message as unknown as {
		db: { run: (statement: string) => void };
	};
	db.run("DROP TABLE thread_message_fts");
};

const fail = async (): Promise<never> => {
	throw new Error("SQLITE_BUSY");
};

describe("a move or delete that fails halfway", () => {
	const change = (action: "trash" | "erase", messageId: string) =>
		deletes().deleteMessages(
			account.accountConfigId,
			[messageId],
			account.accountId,
			{ permanent: action === "erase" },
		);

	for (const action of ["trash", "erase"] as const) {
		it(`puts the mail back when a local write of the ${action} fails`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5, { movedByRemit: true });
			beforeNext(store.threadMessage, "update", fail);

			await assert.rejects(change(action, messageId), /SQLITE_BUSY/);

			const { status, mailboxId, uid, movedByRemit } = await row(messageId);
			assert.deepEqual(
				{ status, mailboxId, uid, movedByRemit },
				{
					status: "active",
					mailboxId: inbox.mailboxId,
					uid: 5,
					movedByRemit: true,
				},
			);
			assert.equal((await listing(messageId))?.mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 0);
		});

		it(`names the mail that a failed ${action} could not put back`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			capture.answer(async () => {
				beforeNext(store.message, "transitionPlacement", fail);
				throw new Error("queue down");
			});

			const outcome = await change(action, messageId);

			assert.deepEqual(outcome.delayedMessageIds, [messageId]);
			assert.notEqual((await row(messageId)).status, "active");
			assert.equal(outcome.trashed.length, action === "erase" ? 0 : 1);
			assert.deepEqual(outcome.refusedMessageIds, []);
		});
	}

	for (const [name, action, failAfterTheOther] of [
		[
			"the lookup before its move to Trash",
			"trash",
			(other: () => Promise<never>) =>
				beforeNext(store.threadMessage, "findByMessageId", other),
		],
		[
			"the mark of its erase",
			"erase",
			(other: () => Promise<never>) =>
				beforeNext(store.message, "transitionPlacement", other),
		],
	] as const) {
		it(`leaves the mark of another request alone when ${name} fails`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			let marked: MessageItem | undefined;
			failAfterTheOther(async () => {
				await change(action, messageId);
				marked = await row(messageId);
				return fail();
			});

			await assert.rejects(change(action, messageId), /SQLITE_BUSY/);

			assert.equal(marked?.status, action === "erase" ? "deleting" : "moving");
			assert.deepEqual(await row(messageId), marked);
			assert.deepEqual(
				queue.map((event) => event.body.messageId),
				[messageId],
			);
		});
	}

	for (const action of ["trash"] as const) {
		it(`answers a ${action} with an error, not as delayed, when only the search index is broken`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			dropSearchTable();

			await assert.rejects(change(action, messageId), (error: Error) =>
				/no such table: thread_message_fts/.test(String(error.cause)),
			);

			const { status, mailboxId, uid } = await row(messageId);
			assert.deepEqual(
				{ status, mailboxId, uid },
				{ status: "active", mailboxId: inbox.mailboxId, uid: 5 },
			);
			assert.equal((await listing(messageId))?.mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 0);
		});
	}

	it("sends the deletes that were marked before one failed", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		beforeNext(store.threadMessage, "update", fail);

		const { refusedMessageIds, trashed } = await deletes().deleteMessages(
			account.accountConfigId,
			messageIds,
			account.accountId,
		);

		const [left] = refusedMessageIds;
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
		const gone = messageIds.filter((id) => id !== left);
		assert.deepEqual(
			trashed.map(({ messageId }) => messageId),
			gone,
		);
		assert.deepEqual(
			queue.map((event) => event.body.messageId),
			gone,
		);
	});

	for (const action of ["trash"] as const) {
		it(`does not need a conversation to ${action} a mail`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			await store.threadMessage.delete(
				account.accountConfigId,
				(await listing(messageId))?.threadMessageId as string,
			);

			await change(action, messageId);

			assert.notEqual((await row(messageId)).mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 1);
		});
	}
});

describe("a delete against the placement it read", () => {
	for (const source of ["INBOX", "Trash"] as const) {
		it(`reports a delete out of ${source} it could not claim`, async () => {
			await world();
			const messageId = await rowIn(
				source === "Trash" ? (trash as MailboxItem) : inbox,
				42,
			);
			beforeNext(store.mailbox, "get", () =>
				store.message.updateUid(messageId, 907, archive.mailboxId),
			);

			const { refusedMessageIds } = await deletes().deleteMessages(
				account.accountConfigId,
				[messageId],
				account.accountId,
				{ permanent: source === "Trash" },
			);

			assert.deepEqual(refusedMessageIds, [messageId]);
			assert.equal((await row(messageId)).mailboxId, archive.mailboxId);
			assert.equal(queue.length, 0);
		});
	}

	it("reports a row whose folder belongs to another account", async () => {
		await world();
		const other = await seedAccount(store);
		const foreign = await seedMailbox(store, other, "INBOX");
		const messageId = await rowIn(foreign, 42);

		const { refusedMessageIds } = await deletes().deleteMessages(
			account.accountConfigId,
			[messageId],
			account.accountId,
		);

		assert.deepEqual(refusedMessageIds, [messageId]);
		assert.equal(queue.length, 0);
	});
});

describe("deleting a message", () => {
	const remove = (messageIds: string[], permanent = false) =>
		deletes().deleteMessages(
			account.accountConfigId,
			messageIds,
			account.accountId,
			permanent ? { permanent } : undefined,
		);

	it("moves it into a Trash the server flagged under a nested path", async () => {
		await world("flagged");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId]);

		assert.equal((await row(messageId)).mailboxId, trash?.mailboxId);
		assert.deepEqual(
			queue.map((event) => [
				event.body.operation,
				event.body.destinationMailboxId,
			]),
			[["move_to_trash", trash?.mailboxId]],
		);
	});

	it("files into a Trash that resolves by name alone", async () => {
		await world("proposed");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId]);

		assert.equal((await row(messageId)).mailboxId, trash?.mailboxId);
	});

	for (const [setup, error, reason] of [
		["none", NoTrashMailboxError, "none"],
		["stale", StaleTrashAppointmentError, "stale"],
	] as const) {
		it(`refuses and touches nothing when the Trash is ${reason}`, async () => {
			await world(setup);
			const messageId = await rowIn(inbox, 5);
			const before = await row(messageId);

			await assert.rejects(
				remove([messageId]),
				(thrown: unknown) =>
					thrown instanceof error &&
					thrown.statusCode === 409 &&
					thrown.publicApiError?.details?.reason === reason,
			);

			assert.equal(queue.length, 0);
			assert.deepEqual(await row(messageId), before);
		});
	}

	it("expunges only when asked for a permanent delete", async () => {
		await world("none");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId], true);

		assert.deepEqual(
			queue.map((event) => event.body.operation),
			["permanent_delete"],
		);
	});

	it("moves the rest of a batch and leaves the message already in Trash", async () => {
		await world("flagged");
		const listed = await rowIn(inbox, 5);
		const trashed = await rowIn(trash as MailboxItem, 5);
		const before = await row(trashed);

		const { refusedMessageIds } = await remove([listed, trashed]);

		assert.deepEqual(refusedMessageIds, [trashed]);
		assert.deepEqual(await row(trashed), before);
		assert.deepEqual(
			queue.map((event) => [event.body.operation, event.body.messageId]),
			[["move_to_trash", listed]],
		);
	});

	it("still names the deletes the queue took when it refuses a later batch", async () => {
		await world("flagged");
		const messageIds: string[] = [];
		for (let uid = 1; uid <= 11; uid += 1) {
			messageIds.push(await rowIn(inbox, uid));
		}
		capture.answer(async () => {
			if (queue.length > 10) throw new Error("queue down");
		});

		const { refusedMessageIds, trashed } = await remove(messageIds);

		const [left] = refusedMessageIds;
		assert.equal(refusedMessageIds.length, 1);
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
		assert.deepEqual(
			trashed.map((message) => [message.messageId, message.mailboxId]).sort(),
			messageIds
				.filter((id) => id !== left)
				.map((id) => [id, inbox.mailboxId])
				.sort(),
		);
	});

	it("withholds a sender whose only other mail is in Junk once this one is in Trash", async () => {
		await world("flagged");
		const raw = eml({ From: "Spam <spam@example.com>" });
		await arriveAt(store, imap, account, junk, raw);
		const kept = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ From: "Spam <spam@example.com>", "Message-ID": "<b@x>" }),
		);
		const sender = () =>
			store.address.getAddress(
				account.accountConfigId,
				deriveAddressId(account.accountConfigId, "spam@example.com"),
			);
		assert.equal((await sender()).flags.junkOnly, undefined);

		await remove([kept]);

		assert.equal((await sender()).flags.junkOnly?.value, true);
	});
});

describe("emptying the Trash", () => {
	const empty = () =>
		deletes().emptyTrash(account.accountConfigId, account.accountId);

	it("empties the appointed Trash, never the folder called Deleted", async () => {
		await world("appointed");
		const binned = await rowIn(trash as MailboxItem, 1);

		const { deletedCount } = await empty();

		assert.equal(deletedCount, 1);
		assert.equal((await row(binned)).status, "deleting");
		assert.deepEqual(
			queue.map((event) => [
				event.body.type,
				event.body.trashMailboxId,
				event.body.trashUidValidity,
			]),
			[["EMPTY_TRASH", trash?.mailboxId, trash?.uidValidity]],
		);
	});

	for (const [setup, error, reason] of [
		["none", NoTrashMailboxError, "none"],
		["proposed", UnconfirmedTrashMailboxError, "unconfirmed"],
		["stale", StaleTrashAppointmentError, "stale"],
	] as const) {
		it(`refuses when the Trash is ${reason}`, async () => {
			await world(setup);
			const kept = trash ? await rowIn(trash, 1) : undefined;

			await assert.rejects(
				empty(),
				(thrown: unknown) =>
					thrown instanceof error &&
					thrown.publicApiError?.details?.reason === reason,
			);

			assert.equal(queue.length, 0);
			if (kept) assert.equal((await row(kept)).status, "active");
		});
	}

	it("marks settled and sync-pending rows but leaves a move into Trash alone", async () => {
		await world("flagged");
		const bin = trash as MailboxItem;
		const settled = await rowIn(bin, 5);
		const pending = await arriveAt(store, imap, account, bin, eml({}));
		const arriving = await rowIn(inbox, 10);
		await moverFor(store)(account.accountId, [arriving], {
			to: bin.mailboxId,
		});

		const { deletedCount } = await empty();

		assert.equal(deletedCount, 2);
		assert.equal((await row(settled)).status, "deleting");
		assert.equal((await row(pending)).status, "deleting");
		assert.equal((await row(arriving)).status, "moving");
	});

	it("reports the same count when pressed twice before the worker runs", async () => {
		await world("flagged");
		const bin = trash as MailboxItem;
		await rowIn(bin, 1);
		await rowIn(bin, 2);

		const first = await empty();
		const second = await empty();

		assert.equal(first.deletedCount, 2);
		assert.equal(second.deletedCount, 2);
		assert.equal(queue.length, 2);
	});
});
