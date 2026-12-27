/** The move that body sync leaves behind: to Junk, or to the folder of a filter. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { PlacementMoveService } from "@remit/mailbox-service";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type { PlacementMovePushEvent } from "../events.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { showCopyNotMade } from "./copy-not-made.js";
import { handlePlacementMovePush } from "./placement-move-push.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	junk: MailboxItem;
	message: SeededMessage;
	placement: PlacementMoveService;
}

const arrange = async (
	options: { unnamed?: boolean; messageIdHeader?: string } = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const junk = await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
	const message = options.unnamed
		? await w.unnamedMessage(inbox)
		: await w.message(inbox, { messageIdHeader: options.messageIdHeader });
	const placement = new PlacementMoveService({
		messageService: w.client.message,
		markerService: w.client.placementMove,
		addressService: w.client.address,
		mailboxSpecialUseService: w.client.mailboxSpecialUse,
		mailboxService: w.client.mailbox,
		queue: w.client.queues.messageManagement,
	});
	return { w, inbox, junk, message, placement };
};

const queuedOf = <T>(w: World, type: string): T => {
	const event = w
		.queued()
		.filter((body) => body.type === type)
		.at(-1) as T | undefined;
	assert.ok(event, `a ${type} was enqueued`);
	return event;
};

const moveToJunk = async (a: Arranged): Promise<PlacementMovePushEvent> => {
	await a.placement.moveMessage(
		a.w.account.accountConfigId,
		a.message.messageId,
		a.junk.mailboxId,
		a.w.account.accountId,
		a.inbox.mailboxId,
	);
	return queuedOf<PlacementMovePushEvent>(a.w, "PLACEMENT_MOVE_PUSH");
};

/** Two calls make the same move, and the second one gets the row first. */
const moveToJunkOvertaken = async (
	a: Arranged,
	beforeOvertakenSends: (
		winner: PlacementMovePushEvent,
	) => Promise<void> = async () => {},
): Promise<PlacementMovePushEvent[]> => {
	const { message, queues } = a.w.client;
	beforeNext(message, "transitionPlacement", async () => {
		const winner = await moveToJunk(a);
		beforeNext(queues.messageManagement, "send", () =>
			beforeOvertakenSends(winner),
		);
	});
	await moveToJunk(a);
	return a.w
		.queued()
		.filter(
			(body) => body.type === "PLACEMENT_MOVE_PUSH",
		) as unknown as PlacementMovePushEvent[];
};

const assertMovedOnce = async (a: Arranged): Promise<void> => {
	const { messageId, messageIdHeader } = a.message;
	const junkUids = a.w.imap.uids("Junk", messageIdHeader);
	assert.equal(junkUids.length, 1);
	assert.deepEqual(a.w.imap.uids("INBOX", messageIdHeader), []);
	const row = await a.w.row(messageId);
	assert.equal(row?.mailboxId, a.junk.mailboxId);
	assert.equal(row?.uid, junkUids[0]);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(await a.w.client.placementMove.find(messageId), null);
};

const pushMove = (
	a: Arranged,
	event: PlacementMovePushEvent,
	receiveCount = 1,
) => handlePlacementMovePush(event, a.w.ctx(), receiveCount);

const roundsOf = (a: Arranged): unknown[] =>
	a.w
		.queued()
		.filter((body) => body.type === "SYNC_MESSAGES")
		.map((body) => body.mailboxId);

describe("a placement move push", () => {
	it("keeps saying that a copy of the mail was not made", async () => {
		const a = await arrange();
		await showCopyNotMade(a.w.client.message, a.message.messageId);

		await pushMove(a, await moveToJunk(a));

		await assertMovedOnce(a);
		assert.equal(
			(await a.w.row(a.message.messageId))?.abandonedMutation,
			MessageMutation.copy,
		);
	});

	it("moves the message on the server, settles the row and clears the marker", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);

		await pushMove(a, event);

		const [junkUid] = a.w.imap.uids("Junk", a.message.messageIdHeader);
		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.uid, junkUid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("withholds the sender of a filing that was cut off before it did", async () => {
		const a = await arrange();
		const { accountConfigId, accountId } = a.w.account;
		beforeNext(a.w.client.address, "reconcileJunkOnlyForMessage", async () => {
			throw new Error("cut off");
		});
		await assert.rejects(moveToJunk(a), /cut off/);

		await pushMove(a, {
			type: "PLACEMENT_MOVE_PUSH",
			eventId: "redriven",
			timestamp: 1,
			accountId,
			accountConfigId,
			messageId: a.message.messageId,
		});

		const { envelopeAddress } = await a.w.client.message.describe(
			a.message.messageId,
		);
		const sender = await a.w.client.address.getAddress(
			accountConfigId,
			envelopeAddress.find(({ addressRole }) => addressRole === "from")
				?.addressId ?? "",
		);
		assert.equal(sender.flags.junkOnly?.value, true);
	});

	it("finds a mail without a Message-ID when the server sends no COPYUID", async () => {
		const a = await arrange({ unnamed: true });
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Junk", unnamedMail("another"), { uid: 7 });

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.deepEqual(a.w.imap.uids("Junk"), [7, 8]);
		assert.equal(row?.uid, 8);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.status, MessageStatus.active);
	});

	// Issue #1122: the destination already held an older copy, and the row must
	// bind to the one this MOVE delivered.
	it("binds to the copy this move delivered when the server sends no COPYUID", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));

		await pushMove(a, event);

		const copies = a.w.imap.uids("Junk", a.message.messageIdHeader);
		assert.equal(copies.length, 2);
		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, Math.max(...copies));
		assert.equal(row?.status, MessageStatus.active);
	});

	it("settles a move that landed although the server answers NONEXISTENT", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		const junkUid = a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));
		a.w.imap.failNext.MOVE = new Error(
			"Command failed: NONEXISTENT no such message",
		);

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, junkUid);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("creates a destination the server does not have and redelivers", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.removeFolder("Junk");

		await assert.rejects(pushMove(a, event), /did not exist/);

		assert.deepEqual(a.w.imap.commands("CREATE"), ["CREATE Junk"]);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
	});

	it("keeps the marker and redelivers when the connection drops", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await assert.rejects(pushMove(a, event), /Connection reset/);

		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
	});

	it("binds to no older copy while the source still holds the message", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));

		await assert.rejects(pushMove(a, event), /unresolved/);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, a.message.uid);
		assert.equal(row?.status, MessageStatus.moving);
	});

	it("trusts the source's list of UIDs over a FETCH that leaves the message out", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");
		const connection = a.w.imap.connection();
		connection.fetchMessages = async () => [];
		const pool = a.w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		}));

		await assert.rejects(
			handlePlacementMovePush(event, a.w.ctx({ pool }), 1),
			/unresolved/,
		);
	});

	it("gives the row back once neither folder holds the message, and has both folders read", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.empty("INBOX");

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.uid, a.message.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.equal(row?.abandonedMutation, MessageMutation.none);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
		assert.deepEqual(roundsOf(a), [a.junk.mailboxId, a.inbox.mailboxId]);
	});

	it("gives the row back when the last attempt breaks and neither folder holds the message", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await pushMove(a, event, 3);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.deepEqual(roundsOf(a), [a.junk.mailboxId, a.inbox.mailboxId]);
	});

	it("settles at the destination when the last attempt breaks after the message landed", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		const landed = a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await pushMove(a, event, 3);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.uid, landed);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("has both folders read once when the worker stopped before it dropped the marker", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		beforeNext(a.w.client.placementMove, "delete", async () => {
			throw new Error("stopped");
		});
		await assert.rejects(pushMove(a, event), /stopped/);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));

		await pushMove(a, event, 2);

		assert.deepEqual(roundsOf(a), [a.junk.mailboxId, a.inbox.mailboxId]);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("keeps a mail with nothing to search by", async () => {
		const held = await arrange({ messageIdHeader: "" });
		const heldEvent = await moveToJunk(held);
		held.w.imap.uidplus = false;
		held.w.imap.ignoreNext.add("MOVE");
		await assert.rejects(pushMove(held, heldEvent), /unresolved/);

		const gone = await arrange({ messageIdHeader: "" });
		const goneEvent = await moveToJunk(gone);
		gone.w.imap.uidplus = false;
		const [{ raw }] = gone.w.imap.messages("INBOX");
		gone.w.imap.empty("INBOX");
		await gone.w.folder("Archive");
		gone.w.imap.deliver("Archive", raw);
		await pushMove(gone, goneEvent);
		await pushMove(gone, goneEvent, 2);
		assert.equal(
			(await gone.w.row(gone.message.messageId))?.mailboxId,
			gone.inbox.mailboxId,
		);
	});

	it("gives the move up when the destination holds the mail with other content", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader, "[SPAM] test"));

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.equal(row?.abandonedMutation, MessageMutation.none);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	// A worker that stops between settling the row and dropping the marker.
	it("moves nothing for a marker whose move has settled", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.deliver("INBOX", mail("<other@example.com>"));
		await a.w.client.message.updateUid(
			a.message.messageId,
			2,
			a.junk.mailboxId,
		);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("moves once when the push of the same move finished before the overtaken call sent its own", async () => {
		const a = await arrange();
		const [, overtaken] = await moveToJunkOvertaken(a, (winner) =>
			pushMove(a, winner),
		);

		await pushMove(a, overtaken);

		assert.equal(a.w.imap.commands("MOVE").length, 1);
		await assertMovedOnce(a);
	});

	it("moves once when two pushes of the same move overlap", async () => {
		const a = await arrange();
		const pushes = await moveToJunkOvertaken(a);
		assert.equal(pushes.length, 2);

		await Promise.all(pushes.map((event) => pushMove(a, event)));

		await assertMovedOnce(a);
	});

	it("drops the marker without connecting when a newer move took the message elsewhere", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		const archive = await a.w.folder("Archive");
		await a.w.client.message.transitionPlacement(
			a.message.messageId,
			{ mailboxId: a.junk.mailboxId },
			{ mailboxId: archive.mailboxId },
		);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("drops the marker without connecting when the destination mailbox was deleted", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.mailbox.delete(a.w.account.accountId, a.junk.mailboxId);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("keeps the marker and moves nothing while the source cursor is rebuilding", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.message.uid]);
	});

	it("ends without connecting when the mail was removed before its push", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.message.delete(a.message.messageId, "MayReturn");

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});
});
