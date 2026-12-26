import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	ConnectionState,
	MailboxCursorState,
	MailboxSpecialUse,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { MessageMoveEvent, PlacementMovePushEvent } from "../events.js";
import {
	mail,
	openStore,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	messageId: string;
	uid: number;
	messageIdHeader: string;
	inboxId: string;
	archiveId: string;
	event: MessageMoveEvent;
}

/** A message in INBOX, moved to Archive through the service the API calls. */
const arrange = async (
	options: {
		olderCopyInArchive?: boolean;
		unnamed?: boolean;
		messageIdHeader?: string;
	} = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const archive = await w.folder("Archive", {
		specialUse: MailboxSpecialUse.Archive,
	});
	const seeded = options.unnamed
		? await w.unnamedMessage(inbox)
		: await w.message(inbox, { messageIdHeader: options.messageIdHeader });
	if (options.olderCopyInArchive) {
		w.imap.deliver("Archive", mail(seeded.messageIdHeader));
	}

	await w.client.messageMove.moveMessage(
		w.account.accountConfigId,
		seeded.messageId,
		archive.mailboxId,
		w.account.accountId,
		inbox.mailboxId,
	);
	const event = w
		.queued()
		.find(
			(body) => body.type === "MESSAGE_MOVE",
		) as unknown as MessageMoveEvent;
	assert.ok(event, "the move enqueued a MESSAGE_MOVE");

	return {
		w,
		messageId: seeded.messageId,
		uid: seeded.uid,
		messageIdHeader: seeded.messageIdHeader,
		inboxId: inbox.mailboxId,
		archiveId: archive.mailboxId,
		event,
	};
};

const run = (a: Arranged, receiveCount = 1) =>
	handleMessageMove(a.event, a.w.ctx(), receiveCount);

const pauseSource = (a: Arranged) =>
	a.w.client.mailbox.update(a.w.account.accountId, a.inboxId, {
		cursorState: MailboxCursorState.rebuilding,
	});

/** Runs the search that the handler asked for last. */
const search = (w: World, receiveCount = 1) =>
	handlePlacementMovePush(
		w
			.queued()
			.findLast(
				({ type }) => type === "PLACEMENT_MOVE_PUSH",
			) as unknown as PlacementMovePushEvent,
		w.ctx(),
		receiveCount,
	);

/** One round notices the new UIDVALIDITY, and the next renumbers the rows. */
const rebuildSource = async (a: Arranged): Promise<void> => {
	a.w.imap.setUidValidity("INBOX", 2);
	await a.w.sync(a.inboxId);
	await a.w.sync(a.inboxId);
};

const resyncs = (w: World): unknown[] =>
	w
		.queued()
		.filter((body) => body.type === "SYNC_MESSAGES")
		.map((body) => body.mailboxId);

const logged = (w: World, key: string, value: string): number =>
	w.logs.filter((line) => line.fields[key] === value).length;

describe("a message move", () => {
	it("lands at the destination and settles the row on the uid the server gave it", async () => {
		const a = await arrange();

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		const [archiveUid] = a.w.imap.uids("Archive", a.messageIdHeader);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.archiveId);
		assert.equal(row?.uid, archiveUid);
		assert.equal(row?.status, MessageStatus.active);
		assert.deepEqual(await a.w.threadRows(a.messageId), [
			{ mailboxId: a.archiveId, uid: archiveUid, isDeleted: false },
		]);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.archiveId]);
	});

	it("refuses a job without version 3 and hands the row back as not moved, also while the account must sign in again", async () => {
		const a = await arrange();
		const { schemaVersion: _, ...unversioned } = a.event;
		await a.w.client.account.update(a.w.account.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});

		await handleMessageMove(
			unversioned as unknown as MessageMoveEvent,
			a.w.ctx(),
			1,
		);

		assert.equal(a.w.imap.connections, 0);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.equal(
			logged(a.w, "alert", "message_move_unknown_schema_version"),
			1,
		);
	});

	// Issue #1122: without COPYUID the destination is asked by Message-ID, and
	// an older copy already there must not take the row.
	it("binds to the copy this move delivered when the server sends no COPYUID", async () => {
		const a = await arrange({ olderCopyInArchive: true });
		a.w.imap.uidplus = false;

		await run(a);

		const copies = a.w.imap.uids("Archive", a.messageIdHeader);
		assert.equal(copies.length, 2);
		assert.equal((await a.w.row(a.messageId))?.uid, Math.max(...copies));
	});

	it("finds a mail without a Message-ID when the server sends no COPYUID", async () => {
		const a = await arrange({ unnamed: true });
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Archive", unnamedMail("another"), { uid: 7 });

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.deepEqual(a.w.imap.uids("Archive"), [7, 8]);
		assert.equal(row?.uid, 8);
		assert.equal(row?.mailboxId, a.archiveId);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("issues nothing when a redelivery finds the move already settled", async () => {
		const a = await arrange();
		await run(a);
		const commands = a.w.imap.log.length;

		await run(a);

		assert.equal(a.w.imap.log.length, commands);
	});

	it("marks the row failed and redelivers when the connection drops mid-move", async () => {
		const a = await arrange();
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.status, MessageStatus.moving);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
	});

	// Issue #655, BROKEN: the message never left, so the row goes back on the
	// pair the server confirmed and says a move gave up.
	it("puts the row back on its source at the ceiling when the message never left", async () => {
		const a = await arrange();
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await run(a, 3);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.notEqual(row?.status, MessageStatus.moving);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.archiveId]);
	});

	it("gives the row back at the ceiling when neither folder holds the mail", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await run(a, 3);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.archiveId]);
	});

	it("creates a destination the server does not have and redelivers", async () => {
		const a = await arrange();
		a.w.imap.removeFolder("Archive");

		await assert.rejects(run(a), /TRYCREATE/);

		assert.deepEqual(a.w.imap.commands("CREATE"), ["CREATE Archive"]);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
	});

	it("hands the row back without connecting when the destination mailbox was deleted", async () => {
		const a = await arrange();
		await a.w.client.mailbox.delete(a.w.account.accountId, a.archiveId);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(logged(a.w, "metric", "message_move_destination_gone"), 1);
		assert.deepEqual(resyncs(a.w), [a.inboxId]);
	});

	it("acks without connecting when the source mailbox was deleted", async () => {
		const a = await arrange();
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inboxId);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});

	it("hands nothing back to a deleted source mailbox when it refuses a job, and syncs the destination", async () => {
		const a = await arrange();
		const { schemaVersion: _, ...unversioned } = a.event;
		await a.w.client.account.update(a.w.account.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inboxId);

		await handleMessageMove(
			unversioned as unknown as MessageMoveEvent,
			a.w.ctx(),
			1,
		);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(resyncs(a.w), [a.archiveId]);
	});

	// Issue #1203: a paused cursor that acked left the row naming the
	// destination with the source's uid, unmovable and undeletable for good.
	it("hands the row back to its source without connecting while the cursor is rebuilding", async () => {
		const a = await arrange();
		await a.w.client.mailbox.update(a.w.account.accountId, a.inboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(logged(a.w, "metric", "message_move_dropped_on_pause"), 1);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.archiveId]);
	});

	// The redelivery half of #1203: the source answers "no" because it was
	// recreated, and Archive holds an older copy. Settling on it would bind the
	// row to mail this move never touched.
	it("never settles a redelivered paused move off a sighting at the destination", async () => {
		const a = await arrange({ olderCopyInArchive: true });
		a.w.imap.empty("INBOX");
		await a.w.client.mailbox.update(a.w.account.accountId, a.inboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a, 2);

		assert.deepEqual(a.w.imap.commands("MOVE"), []);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.equal(
			logged(a.w, "alert", "message_move_paused_placement_unproven"),
			1,
		);
	});

	it("never asks the destination of a redelivered paused move while the source holds the mail", async () => {
		const a = await arrange({ olderCopyInArchive: true });
		await pauseSource(a);

		await run(a, 2);

		assert.deepEqual(
			[...a.w.imap.commands("EXAMINE"), ...a.w.imap.commands("SELECT")],
			["EXAMINE INBOX"],
		);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.synced);
	});

	it("hands a redelivered paused move back when neither folder holds the mail", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		await pauseSource(a);

		await run(a, 2);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.synced);
		assert.equal(logged(a.w, "metric", "message_move_dropped_on_pause"), 1);
	});

	it("gives a redelivered paused move up when the source holds the mail with other content", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("INBOX", mail(a.messageIdHeader, "[SPAM] test"));
		await pauseSource(a);

		await run(a, 2);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
	});

	it("asks no folder about a redelivered paused move of a mail with nothing to search by", async () => {
		const a = await arrange({ messageIdHeader: "" });
		await pauseSource(a);

		await run(a, 2);

		assert.deepEqual(a.w.imap.log, []);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
	});

	// Nothing says whether the server rewrote the mail on arrival or another
	// client put another one there. A row bound to it would later delete it.
	it("gives the move up, and keeps the row and its labels, when the destination holds the mail with other content", async () => {
		const a = await arrange();
		const label = await a.w.client.label.create({
			accountConfigId: a.w.account.accountConfigId,
			name: "Invoices",
		});
		await a.w.client.messageLabel.apply({
			accountConfigId: a.w.account.accountConfigId,
			messageId: a.messageId,
			labelId: label.labelId,
		});
		a.w.imap.empty("INBOX");
		const rewritten = a.w.imap.deliver(
			"Archive",
			mail(a.messageIdHeader, "[SPAM] test"),
		);
		a.w.imap.uidplus = false;

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.equal(logged(a.w, "alert", "message_move_unproven"), 1);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.archiveId]);

		await a.w.sync(a.archiveId);

		const listed = await a.w.client.message.listAllByMailbox(a.archiveId);
		assert.deepEqual(
			listed.map((other) => other.uid),
			[rewritten],
		);
		assert.notEqual(listed[0]?.messageId, a.messageId);
		assert.equal(
			(await a.w.client.messageLabel.listByMessageId(a.messageId)).length,
			1,
		);
	});

	it("binds to no older copy at the destination while the source still holds the mail", async () => {
		const a = await arrange({ olderCopyInArchive: true });
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.ok(await a.w.undoneAt());
		assert.ok(
			!a.w.queued().some((body) => body.type === "PLACEMENT_MOVE_PUSH"),
		);
	});

	// The rebuild gave the mail another UID, and the event still names the one
	// that another mail has now.
	it("moves its own mail when the folder was renumbered after the move was queued", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		const other = a.w.imap.deliver("INBOX", mail("<other@example.com>"), {
			uid: a.uid,
		});
		const renumbered = a.w.imap.deliver("INBOX", mail(a.messageIdHeader));
		await rebuildSource(a);
		assert.equal((await a.w.row(a.messageId))?.uid, renumbered);

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), [other]);
		assert.equal(a.w.imap.uids("Archive", a.messageIdHeader).length, 1);
		assert.equal((await a.w.row(a.messageId))?.status, MessageStatus.active);
	});

	it("gives a move back when a rebuild left the row without a UID, and sync finds its mail", async () => {
		const a = await arrange({ unnamed: true });
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("INBOX", unnamedMail("another"));
		const own = a.w.imap.deliver("INBOX", unnamedMail("the one"));
		await rebuildSource(a);
		assert.equal((await a.w.row(a.messageId))?.uid, 0);

		await run(a);

		assert.deepEqual(a.w.imap.commands("MOVE"), []);
		const givenBack = await a.w.row(a.messageId);
		assert.equal(givenBack?.mailboxId, a.inboxId);
		assert.equal(givenBack?.status, MessageStatus.active);
		assert.equal(givenBack?.abandonedMutation, MessageMutation.move);
		await a.w.sync(a.inboxId);
		assert.deepEqual(await a.w.threadRows(a.messageId), [
			{ mailboxId: a.inboxId, uid: own, isDeleted: false },
		]);
	});

	it("moves neither of two identical mails that a rebuild could not tell apart", async () => {
		const a = await arrange();
		const { internalDate: arrived } = await a.w.client.message.get(a.messageId);
		const internalDate = new Date(arrived);
		a.w.imap.deliver("INBOX", mail(a.messageIdHeader), { internalDate });
		await rebuildSource(a);
		assert.equal((await a.w.row(a.messageId))?.uid, 0);

		await run(a);
		await a.w.sync(a.inboxId);

		assert.deepEqual(a.w.imap.commands("MOVE"), []);
		const listed = await a.w.client.message.listAllByMailbox(a.inboxId);
		assert.deepEqual(
			listed.map(({ uid }) => uid).sort(),
			a.w.imap.uids("INBOX").sort(),
		);
		assert.ok(listed.some(({ messageId }) => messageId === a.messageId));
	});

	it("removes a row without a UID once no folder holds its mail", async () => {
		const a = await arrange();
		await a.w.client.message.renumberUids(a.inboxId, [
			{ messageId: a.messageId, uid: a.uid, newUid: 0 },
		]);
		a.w.imap.empty("INBOX");

		await run(a);
		await search(a.w);

		assert.equal(await a.w.row(a.messageId), undefined);
	});

	it("keeps a row without a UID, and its category, when the mail moves to a folder already asked", async () => {
		const a = await arrange();
		await a.w.client.message.update(a.messageId, {
			category: MessageCategory.newsletter,
		});
		await a.w.client.message.renumberUids(a.inboxId, [
			{ messageId: a.messageId, uid: a.uid, newUid: 0 },
		]);
		a.w.imap.empty("INBOX");
		a.w.imap.addFolder("Projects");
		const passing = a.w.imap.deliver("Projects", mail(a.messageIdHeader));
		a.w.imap.justBefore.set("EXAMINE Projects", () => {
			a.w.imap.expunge("Projects", passing);
			a.w.imap.deliver("INBOX", mail(a.messageIdHeader));
		});

		await run(a);
		await search(a.w);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.abandonedMutation, MessageMutation.move);
		assert.equal(row?.category, MessageCategory.newsletter);
	});

	it("keeps a row without a UID when a folder could not be asked", async () => {
		const a = await arrange();
		await a.w.client.message.renumberUids(a.inboxId, [
			{ messageId: a.messageId, uid: a.uid, newUid: 0 },
		]);
		a.w.imap.empty("INBOX");

		await run(a);
		a.w.imap.failNext.SEARCH = new Error("Connection reset");
		await assert.rejects(search(a.w), /Connection reset/);

		assert.equal((await a.w.row(a.messageId))?.status, MessageStatus.active);
	});

	it("leaves a later move to its own event", async () => {
		const a = await arrange();
		await run(a);
		const records = await a.w.folder("Records");
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.messageId,
			records.mailboxId,
			a.w.account.accountId,
			a.archiveId,
		);

		await run(a, 2);

		assert.equal(a.w.imap.commands("MOVE").length, 1);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, records.mailboxId);
		assert.equal(row?.status, MessageStatus.moving);
	});

	it("brings a mail back from Junk on the server when its spam report is undone", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
		const { messageId, messageIdHeader } = await w.message(inbox);
		const press = {
			accountConfigId: w.account.accountConfigId,
			accountId: w.account.accountId,
			messageId,
			setBy: "user-1",
		};
		const deliver = () =>
			handleMessageMove(
				w
					.queued()
					.findLast(
						(body) => body.type === "MESSAGE_MOVE",
					) as unknown as MessageMoveEvent,
				w.ctx(),
				1,
			);
		await w.client.spamReport.reportSpam(press);
		await deliver();
		assert.equal(w.imap.uids("Junk", messageIdHeader).length, 1);

		await w.client.spamReport.notSpam(press);
		await deliver();

		assert.deepEqual(w.imap.uids("Junk"), []);
		const row = await w.row(messageId);
		assert.equal(row?.mailboxId, inbox.mailboxId);
		assert.deepEqual(w.imap.uids("INBOX"), [row?.uid]);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("moves nothing when the source's UIDVALIDITY changed under it", async () => {
		const a = await arrange();
		a.w.imap.setUidValidity("INBOX", 2);

		await run(a);

		assert.deepEqual(a.w.imap.commands("MOVE"), []);
		assert.equal((await a.w.row(a.messageId))?.mailboxId, a.inboxId);
	});

	it("moves under the destination's current path when it was renamed after enqueue", async () => {
		const a = await arrange();
		a.w.imap.renameFolder("Archive", "Records");
		await a.w.client.mailbox.update(a.w.account.accountId, a.archiveId, {
			fullPath: "Records",
		});

		await run(a);

		assert.equal(a.w.imap.uids("Records", a.messageIdHeader).length, 1);
		assert.equal((await a.w.row(a.messageId))?.mailboxId, a.archiveId);
	});

	it("acks without connecting when the message row is already gone", async () => {
		const a = await arrange();
		await a.w.client.message.delete(a.messageId, "MayReturn");

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});
});
