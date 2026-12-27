import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	AccountItem,
	CreateMessageInput,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { MessagePlacementUnsettledError } from "@remit/data-ports/errors";
import { composeFolderRoleAppointmentName } from "@remit/data-ports/folder-role";
import {
	CanonicalMailboxRole,
	SenderOverride,
	SenderTrust,
} from "@remit/domain-enums";
import { decidePlacement } from "./heuristics/classifyPlacement.js";
import { MessageMoveService } from "./message-move.js";
import { restoreSourcePlacement } from "./restore-source-placement.js";
import { FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	beforeNext,
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "./test-helpers/test-store.js";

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
const service = () => new MessageMoveService(config());

const rowIn = async (
	mailbox: MailboxItem,
	uid: number,
	message: Partial<CreateMessageInput> = {},
) =>
	(await seedMessage(store, account, mailbox, uid, { message })).message
		.messageId;

const midMove = async (uid = 42) => {
	const messageId = await rowIn(inbox, uid);
	await service().moveMessage(
		account.accountConfigId,
		messageId,
		archive.mailboxId,
		account.accountId,
		inbox.mailboxId,
	);
	queue.length = 0;
	return messageId;
};

const settleLater = (messageId: string, uid = 907) =>
	setTimeout(() => {
		void store.message.updateUid(messageId, uid, archive.mailboxId);
	}, 30);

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

describe("a move that fails halfway", () => {
	const change = (_: "move", messageId: string) =>
		service().moveMessages(
			account.accountConfigId,
			[messageId],
			archive.mailboxId,
			account.accountId,
		);

	for (const action of ["move"] as const) {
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
			assert.equal(outcome.moved.length, 1);
		});
	}

	for (const [name, action, failAfterTheOther] of [
		[
			"the mark of its move",
			"move",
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

			assert.equal(marked?.status, "moving");
			assert.deepEqual(await row(messageId), marked);
			assert.deepEqual(
				queue.map((event) => event.body.messageId),
				[messageId],
			);
		});
	}

	for (const action of ["move"] as const) {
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

	/** Runs `action` once the undo is written, before the service goes on. */
	const afterUndo = (action: () => Promise<unknown>) => {
		const undo = store.message.transitionPlacement;
		store.message.transitionPlacement = async (...args) => {
			store.message.transitionPlacement = undo;
			const undone = await undo.apply(store.message, args);
			await action();
			return undone;
		};
	};
	const rowCannotBeRead = async () => beforeNext(store.message, "get", fail);

	for (const [name, next] of [
		["the row can't be read after the undo", rowCannotBeRead],
		[
			"the undo reports an error and the row can't be read",
			async () => {
				await rowCannotBeRead();
				await fail();
			},
		],
	] as const) {
		it(`answers a move out of Trash with an error when ${name}`, async () => {
			await world();
			const messageId = await rowIn(trash as MailboxItem, 5);
			capture.answer(async () => {
				afterUndo(next);
				throw new Error("queue down");
			});

			await assert.rejects(change("move", messageId), /queue down/);

			assert.equal((await listing(messageId))?.mailboxId, trash?.mailboxId);
		});
	}

	for (const action of ["move"] as const) {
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

describe("moving a message", () => {
	it("moves locally first and enqueues the IMAP move from the folder it is in", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);

		await service().moveMessages(
			account.accountConfigId,
			[messageId],
			archive.mailboxId,
			account.accountId,
		);

		const moved = await row(messageId);
		assert.equal(moved.mailboxId, archive.mailboxId);
		assert.equal(moved.syncStatus, "pending");
		assert.deepEqual(
			queue.map((event) => [
				event.body.type,
				event.body.schemaVersion,
				event.body.sourceMailboxId,
				event.body.uid,
			]),
			[["MESSAGE_MOVE", 3, inbox.mailboxId, 337]],
		);
	});

	it("does nothing for a move into the folder the message is already in", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);
		const before = await row(messageId);

		await service().moveMessages(
			account.accountConfigId,
			[messageId],
			inbox.mailboxId,
			account.accountId,
		);

		assert.equal(queue.length, 0);
		assert.deepEqual(await row(messageId), before);
	});

	it("does not report a message that is gone as moved", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);

		const { moved } = await service().moveMessages(
			account.accountConfigId,
			[messageId, "msg-gone"],
			archive.mailboxId,
			account.accountId,
		);

		assert.deepEqual(
			moved.map((message) => [message.messageId, message.mailboxId]),
			[[messageId, inbox.mailboxId]],
		);
	});

	it("moves the others while one is being erased", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		const [read] = await store.message.get(messageIds);
		const other = messageIds.find((id) => id !== read.messageId) as string;
		await store.message.hide(inbox.mailboxId, [read.messageId]);
		const erasing = await row(read.messageId);
		const move = (ids: string[]) =>
			service().moveMessages(
				account.accountConfigId,
				ids,
				archive.mailboxId,
				account.accountId,
			);

		const { moved } = await move(messageIds);

		assert.deepEqual(
			moved.map(({ messageId }) => messageId),
			[other],
		);
		assert.deepEqual(await row(read.messageId), erasing);
		assert.deepEqual((await move([read.messageId])).moved, []);
	});

	it("names a failure only when a message stayed behind", async () => {
		await world();
		const [last, ...two] = [
			await rowIn(inbox, 1),
			await rowIn(inbox, 2),
			await rowIn(inbox, 3),
		];
		capture.answer(async () => {
			beforeNext(store.message, "transitionPlacement", fail);
			throw new Error("queue down");
		});
		const move = (messageIds: string[]) =>
			service().moveMessages(
				account.accountConfigId,
				messageIds,
				archive.mailboxId,
				account.accountId,
			);

		const nothingLeft = await move([last]);
		const oneLeft = await move(two);

		assert.deepEqual(nothingLeft.delayedMessageIds, [last]);
		assert.equal(nothingLeft.fault, undefined);
		assert.equal(oneLeft.moved.length, 1);
		assert.match(String(oneLeft.fault), /was not undone/);
	});

	it("still names the moves the queue took when it refuses a later one", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		capture.answer(async () => {
			if (queue.length > 1) throw new Error("queue down");
		});
		const move = () =>
			service().moveMessages(
				account.accountConfigId,
				messageIds,
				archive.mailboxId,
				account.accountId,
			);

		const { moved } = await move();

		const [accepted] = queue.map((event) => event.body.messageId);
		assert.deepEqual(
			moved.map((message) => [message.messageId, message.mailboxId]),
			[[accepted, inbox.mailboxId]],
		);
		const left = messageIds.find((id) => id !== accepted) as string;
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
	});

	it("binds the confirmed folder and uid once an in-flight move settles", async () => {
		await world();
		const messageId = await midMove();

		settleLater(messageId);
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			inbox.mailboxId,
			account.accountId,
			archive.mailboxId,
		);

		assert.deepEqual(
			queue.map((event) => [event.body.sourceMailboxId, event.body.uid]),
			[[archive.mailboxId, 907]],
		);
	});

	it("refuses and writes nothing while the earlier move never settles", async () => {
		await world();
		const messageId = await midMove();
		const before = await row(messageId);

		await assert.rejects(
			service().moveMessage(
				account.accountConfigId,
				messageId,
				inbox.mailboxId,
				account.accountId,
				archive.mailboxId,
			),
			(error: unknown) =>
				error instanceof MessagePlacementUnsettledError &&
				error.statusCode === 409 &&
				error.publicApiError?.details?.reason === "in_flight",
		);

		assert.equal(queue.length, 0);
		assert.deepEqual(await row(messageId), before);
	});

	it("never answers the same-folder skip from a folder the message has not reached", async () => {
		await world();
		const messageId = await midMove();

		await assert.rejects(
			service().moveMessage(
				account.accountConfigId,
				messageId,
				archive.mailboxId,
				account.accountId,
				archive.mailboxId,
			),
			MessagePlacementUnsettledError,
		);
		assert.equal(queue.length, 0);
	});

	it("moves no part of a batch while one row is in flight", async () => {
		await world();
		const settled = await rowIn(inbox, 11);
		const moving = await midMove();

		await assert.rejects(
			service().moveMessages(
				account.accountConfigId,
				[settled, moving],
				archive.mailboxId,
				account.accountId,
			),
			MessagePlacementUnsettledError,
		);

		assert.equal(queue.length, 0);
		assert.equal((await row(settled)).mailboxId, inbox.mailboxId);
	});

	it("moves a row a move gave up on without waiting", async () => {
		await world();
		const stranded = await midMove();
		await restoreSourcePlacement(
			{ messageService: store.message },
			{
				messageId: stranded,
				sourceMailboxId: inbox.mailboxId,
				uid: 42,
				syncStatus: "abandoned",
				abandonedMutation: "move",
			},
		);
		assert.equal((await row(stranded)).syncStatus, "abandoned");

		const startedAt = Date.now();
		await service().moveMessage(
			account.accountConfigId,
			stranded,
			archive.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);

		assert.ok(Date.now() - startedAt < 150);
		assert.equal((await row(stranded)).mailboxId, archive.mailboxId);
	});
});

describe("a user move after Remit filed a message in Junk", () => {
	it("keeps the message in Junk when the user moves it out and back", async () => {
		await world();
		const messageId = await rowIn(junk, 7, { movedByRemit: true });
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			inbox.mailboxId,
			account.accountId,
			junk.mailboxId,
		);
		await store.message.updateUid(messageId, 8, inbox.mailboxId);
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			junk.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);

		const row = await store.message.get(messageId);
		assert.equal(row.movedByRemit, false);
		const decision = decidePlacement(
			row,
			"junk",
			SenderTrust.Vip,
			SenderOverride.None,
			false,
			false,
			{ state: "Rescue", cleared: "sender=vip" },
		);
		assert.equal(decision.destination, undefined);
	});
});
