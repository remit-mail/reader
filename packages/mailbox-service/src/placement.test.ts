import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	AccountItem,
	CreateMessageInput,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { MessagePlacementUnsettledError } from "@remit/data-ports/errors";
import { deriveAddressId } from "@remit/data-ports/id";
import { MessageMoveService } from "./message-move.js";
import { PlacementMoveService } from "./placement-move.js";
import { resolveExhaustedPlacementMoveFailure } from "./placement-move-terminal.js";
import { outcomesOf } from "./side-by-side.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	beforeNext,
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
	silentLog,
} from "./test-helpers/test-store.js";

let store: Store;
let capture: RecordingQueue;
let queue: RecordedMessage[];
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let archive: MailboxItem;
let receipts: MailboxItem;
let junk: MailboxItem;
let trash: MailboxItem;

beforeEach(async () => {
	capture = recordingQueue();
	queue = capture.sent;
	store = await openStore();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	archive = await seedMailbox(store, account, "Archive");
	receipts = await seedMailbox(store, account, "Receipts");
	junk = await seedMailbox(store, account, "Junk", { specialUse: "Junk" });
	trash = await seedMailbox(store, account, "Trash", { specialUse: "Trash" });
	for (const mailbox of await store.mailbox.listAllByAccount(
		account.accountId,
	)) {
		imap.addFolder(mailbox.fullPath);
	}
});

afterEach(async () => {
	await store.close();
});

const filing = () =>
	new PlacementMoveService({
		messageService: store.message,
		markerService: store.placementMove,
		addressService: store.address,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		mailboxService: store.mailbox,
		queue: capture,
		moveSettleTimeoutMs: 200,
		moveSettlePollMs: 10,
	});

const userMoves = () =>
	new MessageMoveService({
		messageService: store.message,
		mailboxService: store.mailbox,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		threadMessageService: store.threadMessage,
		addressService: store.address,
		queue: capture.fifo,
		moveSettleTimeoutMs: 200,
		moveSettlePollMs: 10,
	});

const rowIn = async (
	mailbox: MailboxItem,
	uid: number,
	message: Partial<CreateMessageInput> = {},
) =>
	(await seedMessage(store, account, mailbox, uid, { message })).message
		.messageId;

const row = (messageId: string) => store.message.get(messageId);

const listing = async (messageId: string) =>
	(
		await store.threadMessage.findAllByMessageId(
			account.accountConfigId,
			messageId,
		)
	)[0];

const file = async (messageId: string, destination: MailboxItem) =>
	filing().moveMessage(
		account.accountConfigId,
		messageId,
		destination.mailboxId,
		account.accountId,
		(await store.message.get(messageId)).mailboxId,
	);

const confirmMove = async (messageId: string, uid: number) => {
	const marker = await store.placementMove.find(messageId);
	await store.message.updateUid(
		messageId,
		uid,
		marker?.destinationMailboxId ?? "",
	);
	await store.placementMove.delete(messageId);
};

const settleElsewhere = (messageId: string) => () =>
	store.message.updateUid(messageId, 907, archive.mailboxId);

describe("a classification filing", () => {
	it("counts a mail as moved whose push has already run, and leaves its marker alone", async () => {
		const confirmed = await rowIn(inbox, 42);
		const running = await rowIn(inbox, 43);
		const waiting = await rowIn(inbox, 44);
		// Another job queued these pushes before the batch of this one is answered.
		capture.answer(async () => {
			await confirmMove(confirmed, 900);
			await store.placementMove.updateState(running, "processing");
		});

		const ended = await filing().moveSideBySide(
			account.accountConfigId,
			[confirmed, running, waiting],
			async (messageId) => [
				messageId,
				archive.mailboxId,
				account.accountId,
				inbox.mailboxId,
			],
		);

		assert.deepEqual(outcomesOf(ended), ["filed", "filed", "filed"]);
		const markers = await Promise.all(
			[confirmed, running, waiting].map((id) => store.placementMove.find(id)),
		);
		assert.deepEqual(
			markers.map((marker) => marker?.state),
			[undefined, "processing", "queued"],
		);
	});

	for (const [name, again] of [
		["another folder", () => receipts],
		["the same folder", () => archive],
	] as const) {
		it(`finishes a move to ${name} whose job stopped while an earlier one was still queueing`, async () => {
			const messageId = await rowIn(inbox, 42);
			// The first move is confirmed and put back by hand, and a second job stops
			// between its marker and its move, before the first job hears of the queue.
			capture.answer(async () => {
				capture.answer(async () => {});
				await confirmMove(messageId, 900);
				await store.message.transitionPlacement(
					messageId,
					{ mailboxId: archive.mailboxId, uid: 900 },
					{ mailboxId: inbox.mailboxId, uid: 43 },
				);
				beforeNext(store.message, "transitionPlacement", async () => {
					throw new Error("the second job stopped");
				});
				await assert.rejects(file(messageId, again()), /second job stopped/);
			});
			await file(messageId, archive);
			assert.equal(
				(await store.placementMove.find(messageId))?.state,
				"pending",
			);
			const sent = queue.length;

			await file(messageId, again());

			assert.equal((await row(messageId)).mailboxId, again().mailboxId);
			assert.equal(queue.length, sent + 1);
			assert.equal(
				(await store.placementMove.find(messageId))?.state,
				"queued",
			);
		});
	}

	it("moves the row and its listing locally, leaves a queued marker and enqueues the push", async () => {
		const messageId = await rowIn(inbox, 42);

		await file(messageId, junk);

		const moved = await row(messageId);
		assert.equal(moved.mailboxId, junk.mailboxId);
		assert.equal(moved.status, "moving");
		assert.equal(moved.originalUid, 42);
		assert.equal((await listing(messageId)).mailboxId, junk.mailboxId);
		assert.equal((await store.placementMove.find(messageId))?.state, "queued");
		assert.deepEqual(
			queue.map((event) => event.body.type),
			["PLACEMENT_MOVE_PUSH"],
		);
	});

	it("withholds the sender of a message it files into Junk", async () => {
		const messageId = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ From: "Spam <spam@example.com>" }),
		);

		await file(messageId, junk);

		const sender = await store.address.getAddress(
			account.accountConfigId,
			deriveAddressId(account.accountConfigId, "spam@example.com"),
		);
		assert.equal(sender.flags.junkOnly?.value, true);
	});

	it("withholds the sender on the retry of a call that broke after the move", async () => {
		const messageId = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ From: "Spam <spam@example.com>" }),
		);
		beforeNext(store.address, "reconcileJunkOnlyForMessage", async () => {
			throw new Error("broke after the move");
		});
		await assert.rejects(file(messageId, junk), /broke after the move/);

		await file(messageId, junk);

		const sender = await store.address.getAddress(
			account.accountConfigId,
			deriveAddressId(account.accountConfigId, "spam@example.com"),
		);
		assert.equal(sender.flags.junkOnly?.value, true);
	});

	it("does nothing for a message already in the destination", async () => {
		const messageId = await rowIn(junk, 42);

		await file(messageId, junk);

		assert.equal(await store.placementMove.find(messageId), null);
		assert.equal(queue.length, 0);
	});

	it("binds a second filing to the confirmed row once the first move settles", async () => {
		const messageId = await rowIn(inbox, 42);
		await file(messageId, archive);

		setTimeout(() => void confirmMove(messageId, 907), 30);
		await file(messageId, junk);

		const marker = await store.placementMove.find(messageId);
		assert.equal(marker?.sourceMailboxId, archive.mailboxId);
		assert.equal((await row(messageId)).originalUid, 907);
	});

	it("leaves the first move standing when it never settles", async () => {
		const messageId = await rowIn(inbox, 42);
		await file(messageId, archive);

		await assert.rejects(file(messageId, junk), /has not settled/);

		const marker = await store.placementMove.find(messageId);
		assert.equal(marker?.sourceMailboxId, inbox.mailboxId);
		assert.equal(marker?.destinationMailboxId, archive.mailboxId);
	});

	it("drives a marker whose push never went out forward without moving again", async () => {
		const messageId = await rowIn(inbox, 42);
		await file(messageId, archive);
		await store.placementMove.updateState(messageId, "pending");

		await file(messageId, archive);

		assert.equal((await store.placementMove.find(messageId))?.state, "queued");
		assert.equal((await row(messageId)).originalUid, 42);
		assert.equal(queue.length, 2);
	});

	it("makes the move on the retry of a call that broke between the marker and the row", async () => {
		const messageId = await rowIn(inbox, 42);
		beforeNext(store.message, "transitionPlacement", async () => {
			throw new Error("broke after the marker");
		});
		await assert.rejects(file(messageId, archive), /broke after the marker/);
		assert.equal((await store.placementMove.find(messageId))?.state, "pending");
		assert.equal((await row(messageId)).mailboxId, inbox.mailboxId);

		assert.equal(await file(messageId, archive), "filed");

		const moved = await row(messageId);
		assert.equal(moved.mailboxId, archive.mailboxId);
		assert.equal(moved.status, "moving");
		assert.equal(moved.originalMailboxId, inbox.mailboxId);
		assert.equal(moved.originalUid, 42);
		assert.equal((await listing(messageId)).mailboxId, archive.mailboxId);
		assert.equal((await store.placementMove.find(messageId))?.state, "queued");
		assert.equal(queue.length, 1);
	});

	it("drops the marker of a call that broke when a delete claims the message before the retry", async () => {
		const messageId = await rowIn(inbox, 42);
		beforeNext(store.message, "transitionPlacement", async () => {
			throw new Error("broke after the marker");
		});
		await assert.rejects(file(messageId, archive), /broke after the marker/);
		await userMoves().deleteMessages(
			account.accountConfigId,
			[messageId],
			account.accountId,
			{ permanent: true },
		);

		assert.equal(await file(messageId, archive), "skipped");

		assert.equal(await store.placementMove.find(messageId), null);
		assert.equal((await row(messageId)).status, "deleting");
	});

	it("keeps the marker when a second filing to the same folder overtakes the first", async () => {
		const messageId = await rowIn(inbox, 42);
		beforeNext(store.message, "transitionPlacement", async () => {
			assert.equal(await file(messageId, archive), "filed");
		});

		assert.equal(await file(messageId, archive), "filed");

		const moved = await row(messageId);
		assert.equal(moved.mailboxId, archive.mailboxId);
		assert.equal(moved.originalUid, 42);
		assert.equal((await listing(messageId)).mailboxId, archive.mailboxId);
		assert.equal((await store.placementMove.find(messageId))?.state, "queued");
	});

	it("skips a message a delete has claimed without waiting", async () => {
		const messageId = await rowIn(inbox, 42);
		await userMoves().deleteMessages(
			account.accountConfigId,
			[messageId],
			account.accountId,
			{ permanent: true },
		);
		assert.equal((await row(messageId)).status, "deleting");
		queue.length = 0;

		const startedAt = Date.now();
		await file(messageId, junk);

		assert.ok(Date.now() - startedAt < 100);
		assert.equal(await store.placementMove.find(messageId), null);
		assert.equal(queue.length, 0);
	});

	it("writes nothing, listing included, when the row settles elsewhere mid-decision", async () => {
		const messageId = await rowIn(inbox, 42);
		beforeNext(store.placementMove, "put", settleElsewhere(messageId));

		await file(messageId, junk);

		const after = await row(messageId);
		assert.equal(after.mailboxId, archive.mailboxId);
		assert.equal(after.uid, 907);
		assert.equal((await listing(messageId)).mailboxId, inbox.mailboxId);
		assert.equal(await store.placementMove.find(messageId), null);
		assert.equal(queue.length, 0);
	});
});

describe("a user mutation writes only against the placement it read", () => {
	it("refuses a move when the row settles elsewhere mid-decision", async () => {
		const messageId = await rowIn(inbox, 42);
		beforeNext(store.mailbox, "get", settleElsewhere(messageId));

		await assert.rejects(
			userMoves().moveMessage(
				account.accountConfigId,
				messageId,
				junk.mailboxId,
				account.accountId,
				inbox.mailboxId,
			),
			MessagePlacementUnsettledError,
		);

		const after = await row(messageId);
		assert.equal(after.mailboxId, archive.mailboxId);
		assert.equal(after.status, "active");
		assert.equal(queue.length, 0);
	});

	for (const source of ["INBOX", "Trash"] as const) {
		it(`reports a delete out of ${source} it could not claim`, async () => {
			const messageId = await rowIn(source === "Trash" ? trash : inbox, 42);
			beforeNext(store.mailbox, "get", settleElsewhere(messageId));

			const { refusedMessageIds } = await userMoves().deleteMessages(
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
		const other = await seedAccount(store);
		const foreign = await seedMailbox(store, other, "INBOX");
		const messageId = await rowIn(foreign, 42);

		const { refusedMessageIds } = await userMoves().deleteMessages(
			account.accountConfigId,
			[messageId],
			account.accountId,
		);

		assert.deepEqual(refusedMessageIds, [messageId]);
		assert.equal(queue.length, 0);
	});
});

describe("a filing that exhausted its retries", () => {
	const resolve = (
		messageId: string,
		uid: number,
		source: MailboxItem,
		placement: Pick<MessageItem, "status" | "mailboxId" | "uid">,
	) =>
		resolveExhaustedPlacementMoveFailure(
			{
				messageService: store.message,
				markerService: store.placementMove,
				log: silentLog,
			},
			{
				placement,
				accountId: account.accountId,
				accountConfigId: account.accountConfigId,
				messageId,
				uid,
				sourceMailboxId: source.mailboxId,
				sourceMailboxPath: source.fullPath,
				getConnection: async () => imap.connection(),
			},
		);

	const filedFromInbox = async () => {
		const uid = imap.deliver("INBOX", eml({}));
		const messageId = await rowIn(inbox, uid);
		await file(messageId, junk);
		const read = await row(messageId);
		return {
			messageId,
			uid,
			placement: {
				status: read.status,
				mailboxId: read.mailboxId,
				uid: read.uid,
			},
		};
	};

	it("removes the row of a message gone from the folder it left", async () => {
		const { messageId, uid, placement } = await filedFromInbox();
		imap.expunge("INBOX", uid);

		const { outcome } = await resolve(messageId, uid, inbox, placement);

		assert.equal(outcome, "reconciled");
		await assert.rejects(row(messageId));
		assert.equal(await store.placementMove.find(messageId), null);
	});

	it("puts a message still in its source back there instead of leaving it moving", async () => {
		const { messageId, uid, placement } = await filedFromInbox();

		const { outcome } = await resolve(messageId, uid, inbox, placement);

		assert.equal(outcome, "broken");
		const restored = await row(messageId);
		assert.equal(restored.mailboxId, inbox.mailboxId);
		assert.equal(restored.uid, uid);
		assert.equal(restored.status, "active");
		assert.equal(restored.abandonedMutation, "none");
		assert.equal((await listing(messageId)).mailboxId, inbox.mailboxId);
		assert.equal(await store.placementMove.find(messageId), null);
	});

	it("does not read a dropped FETCH row as the message being gone", async () => {
		const { messageId, uid, placement } = await filedFromInbox();
		const connection = imap.connection();
		connection.fetchMessages = async () => [];

		const { outcome } = await resolveExhaustedPlacementMoveFailure(
			{
				messageService: store.message,
				markerService: store.placementMove,
				log: silentLog,
			},
			{
				placement,
				accountId: account.accountId,
				accountConfigId: account.accountConfigId,
				messageId,
				uid,
				sourceMailboxId: inbox.mailboxId,
				sourceMailboxPath: "INBOX",
				getConnection: async () => connection,
			},
		);

		assert.equal(outcome, "broken");
		assert.ok(await row(messageId));
	});

	it("leaves a row another lane already settled to that lane", async () => {
		const { messageId, uid, placement } = await filedFromInbox();
		await confirmMove(messageId, 5);

		const { outcome } = await resolve(messageId, uid, inbox, placement);

		assert.equal(outcome, "broken");
		const after = await row(messageId);
		assert.equal(after.mailboxId, junk.mailboxId);
		assert.equal((await listing(messageId)).mailboxId, junk.mailboxId);
	});
});
