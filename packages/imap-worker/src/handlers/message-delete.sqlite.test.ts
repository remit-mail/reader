import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { RemitClient } from "@remit/backend/client";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { contentHashOf } from "@remit/mailbox-service";
import type {
	MessageCopyEvent,
	MessageDeleteEvent,
	PlacementMovePushEvent,
} from "../events.js";
import {
	mail,
	openStore,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { handleMessageCopy } from "./message-copy.js";
import { handleMessageDelete } from "./message-delete.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMessages } from "./sync-messages.js";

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
	trashId: string;
	event: MessageDeleteEvent;
}

/**
 * A message in INBOX, deleted through the service the API calls, so the row
 * the handler finds and the event it gets are the ones a person's delete
 * leaves behind.
 */
const arrange = async (
	options: {
		permanent?: boolean;
		olderCopyInTrash?: boolean;
		unnamed?: boolean;
		body?: string;
	} = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const seeded = options.unnamed
		? await w.unnamedMessage(inbox, options.body)
		: await w.message(inbox);
	if (options.olderCopyInTrash)
		w.imap.deliver("Trash", mail(seeded.messageIdHeader));

	await w.client.messageMove.deleteMessage(
		w.account.accountConfigId,
		seeded.messageId,
		w.account.accountId,
		{ permanent: options.permanent },
	);
	const event = w
		.queued()
		.find(
			(body) => body.type === "MESSAGE_DELETE",
		) as unknown as MessageDeleteEvent;
	assert.ok(event, "the delete enqueued a MESSAGE_DELETE");

	return {
		w,
		messageId: seeded.messageId,
		uid: seeded.uid,
		messageIdHeader: seeded.messageIdHeader,
		inboxId: inbox.mailboxId,
		trashId: trash.mailboxId,
		event,
	};
};

const run = (a: Arranged, receiveCount = 1, event = a.event) =>
	handleMessageDelete(event, a.w.ctx(), receiveCount);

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

const client = (): RemitClient => store.client;

const sync = (a: Arranged, mailboxId: string) =>
	syncMessages(
		{
			type: "SYNC_MESSAGES",
			eventId: `sync-${mailboxId}`,
			timestamp: Date.now(),
			accountId: a.w.account.accountId,
			mailboxId,
		},
		a.w.ctx(),
	);

/** Back in the folder it was deleted from, visible, with the "Not deleted" mark. */
const assertNotDeleted = async (
	a: Arranged,
	syncStatus: string = MessageSyncStatus.abandoned,
): Promise<void> => {
	const row = await a.w.row(a.messageId);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(row?.syncStatus, syncStatus);
	assert.equal(row?.abandonedMutation, MessageMutation.delete);
	assert.deepEqual(await a.w.threadRows(a.messageId), [
		{ mailboxId: a.inboxId, uid: a.uid, isDeleted: false },
	]);
};

describe("a move to Trash", () => {
	it("lands in Trash and settles the row on the uid the server gave it", async () => {
		const a = await arrange();

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		const [trashUid] = a.w.imap.uids("Trash", a.messageIdHeader);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.trashId);
		assert.equal(row?.uid, trashUid);
		assert.equal(row?.status, MessageStatus.active);
		assert.deepEqual(await a.w.threadRows(a.messageId), [
			{ mailboxId: a.trashId, uid: trashUid, isDeleted: false },
		]);
	});

	// Issue #1122. Without UIDPLUS the destination is asked by Message-ID, and
	// Trash already holds an older copy: binding the row to it lets Empty Trash
	// expunge the wrong one and leaves the fresh copy unreachable.
	it("settles on the copy this move delivered when the server sends no COPYUID", async () => {
		const a = await arrange({ olderCopyInTrash: true });
		a.w.imap.uidplus = false;

		await run(a);

		const copies = a.w.imap.uids("Trash", a.messageIdHeader);
		assert.equal(copies.length, 2);
		assert.equal((await a.w.row(a.messageId))?.uid, Math.max(...copies));
	});

	it("concludes nothing from a search of Trash that failed, and redelivers", async () => {
		const a = await arrange();
		a.w.imap.uidplus = false;
		a.w.imap.failNext.EXAMINE = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		assert.equal((await a.w.row(a.messageId))?.status, MessageStatus.moving);
	});

	it("finds a mail without a Message-ID when the server sends no COPYUID", async () => {
		const a = await arrange({ unnamed: true });
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Trash", unnamedMail("another"), { uid: 7 });

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.deepEqual(a.w.imap.uids("Trash"), [7, 8]);
		assert.equal(row?.uid, 8);
		assert.equal(row?.mailboxId, a.trashId);
		assert.equal(row?.status, MessageStatus.active);
	});

	// One Message-ID can have several server copies. A source that still holds
	// the uid proves the MOVE never ran, so the older copy in Trash is not this
	// message and must never settle the row.
	it("never settles on an older copy in Trash while the source still holds the message", async () => {
		const a = await arrange({ olderCopyInTrash: true });
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");

		await run(a);

		await assertNotDeleted(a);
		assert.ok(await a.w.undoneAt());
		assert.ok(
			!a.w.queued().some((body) => body.type === "PLACEMENT_MOVE_PUSH"),
		);
	});

	// A row bound to a mail nothing proves to be its own would let Empty Trash
	// expunge that mail.
	it("gives the delete up when Trash holds the mail with other content", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("Trash", mail(a.messageIdHeader, "[SPAM] test"));
		a.w.imap.uidplus = false;

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.equal(row?.abandonedMutation, MessageMutation.delete);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.trashId]);
	});

	it("follows a message another client moved to Trash before the sync saw it", async () => {
		const a = await arrange();
		a.w.imap.expunge("INBOX", a.uid);
		const trashUid = a.w.imap.deliver("Trash", mail(a.messageIdHeader));

		await run(a);

		assert.deepEqual(a.w.imap.uids("Trash", a.messageIdHeader), [trashUid]);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.trashId);
		assert.equal(row?.uid, trashUid);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("issues nothing when a redelivery finds the delete already settled", async () => {
		const a = await arrange();
		await run(a);
		const settled = await a.w.row(a.messageId);
		const commands = a.w.imap.log.length;

		await run(a);

		assert.equal(
			a.w.imap.log.length,
			commands,
			"no IMAP command on redelivery",
		);
		assert.deepEqual(await a.w.row(a.messageId), settled);
	});

	it("marks the row failed and redelivers when the connection drops mid-move", async () => {
		const a = await arrange();
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.status, MessageStatus.moving);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
	});

	// Issue #980. At the ceiling the server is asked where the message is, and
	// a message that never left INBOX puts the row back there.
	it("puts the row back on its source at the ceiling when the message never left", async () => {
		const a = await arrange();
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await run(a, 3);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.notEqual(row?.status, MessageStatus.moving);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.trashId]);
	});

	it("hands the row back without creating a Trash the server does not have", async () => {
		const a = await arrange();
		a.w.imap.removeFolder("Trash");

		await run(a);

		assert.deepEqual(a.w.imap.commands("CREATE"), []);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.uid, a.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.failed);
		assert.equal(row?.abandonedMutation, MessageMutation.delete);
		assert.equal(a.w.queued().at(-1)?.type, "PLACEMENT_MOVE_PUSH");
	});

	it("hands the row back without connecting while the source cursor is rebuilding", async () => {
		const a = await arrange();
		await client().mailbox.update(a.w.account.accountId, a.inboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(
			a.w.logs.filter(
				(line) => line.fields.metric === "message_delete_dropped_on_pause",
			).length,
			1,
		);
		assert.deepEqual(resyncs(a.w), [a.inboxId, a.trashId]);
	});

	// The folder was deleted and recreated on the server: uid 1 now names
	// whatever the server put there. Nothing may be moved by it.
	it("moves nothing when the source's UIDVALIDITY changed under it", async () => {
		const a = await arrange();
		a.w.imap.setUidValidity("INBOX", 2);

		await run(a);

		assert.deepEqual(a.w.imap.commands("MOVE"), []);
		assert.equal((await a.w.row(a.messageId))?.mailboxId, a.inboxId);
		const inbox = await client().mailbox.get(a.w.account.accountId, a.inboxId);
		assert.notEqual(inbox.cursorState, MailboxCursorState.normal);
	});

	it("moves from the folder's current path when it was renamed after enqueue", async () => {
		const a = await arrange();
		a.w.imap.renameFolder("INBOX", "Old/Inbox");
		await client().mailbox.update(a.w.account.accountId, a.inboxId, {
			fullPath: "Old/Inbox",
		});

		await run(a);

		assert.deepEqual(a.w.imap.uids("Old/Inbox"), []);
		assert.equal(a.w.imap.uids("Trash", a.messageIdHeader).length, 1);
	});

	it("refuses an event minted under an unknown contract and hands the row back", async () => {
		const a = await arrange();

		await run(a, 1, {
			...a.event,
			schemaVersion: 2,
		} as unknown as MessageDeleteEvent);

		assert.equal(a.w.imap.connections, 0);
		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
	});
});

describe("a permanent delete", () => {
	it("expunges the message and removes every local row", async () => {
		const a = await arrange({ permanent: true });

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await a.w.threadRows(a.messageId), []);
	});

	it("erases nothing and says so when a server without UIDPLUS would erase other mail too", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.uidplus = false;
		a.w.imap.deliver("INBOX", mail("<marked@example.com>"), {
			flags: ["\\Deleted"],
		});

		await run(a);

		assert.equal(a.w.imap.uids("INBOX").length, 2);
		await assertNotDeleted(a);
		assert.ok(await a.w.undoneAt());
	});

	// The first sync notices the new UIDVALIDITY, and the second renumbers the row.
	for (const [when, syncs] of [
		["before a sync noticed", 0],
		["while it waits for its rebuild", 1],
		["after its rebuild", 2],
	] as const) {
		it(`says that nothing was deleted when the folder was made anew, ${when}`, async () => {
			const a = await arrange({ permanent: true });
			a.w.imap.setUidValidity("INBOX", 2);
			for (let i = 0; i < syncs; i += 1) await a.w.sync(a.inboxId);

			await run(a);

			assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
			assert.ok(await a.w.undoneAt());
			await assertNotDeleted(a);

			await a.w.sync(a.inboxId);
			await a.w.sync(a.inboxId);
			await assertNotDeleted(a);
		});
	}

	it("gives the mail back while a copy of it still has to be made", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const projects = await w.folder("Projects");
		const { messageId, uid, messageIdHeader } = await w.message(inbox);
		const { accountConfigId, accountId } = w.account;
		await w.client.messageMove.copyMessage(
			accountConfigId,
			messageId,
			projects.mailboxId,
			accountId,
		);
		const copy = w.queued().at(-1) as unknown as MessageCopyEvent;
		await w.client.messageMove.deleteMessage(
			accountConfigId,
			messageId,
			accountId,
			{ permanent: true },
		);
		const event = w.queued().at(-1) as unknown as MessageDeleteEvent;

		await handleMessageDelete(event, w.ctx(), 1);

		assert.deepEqual(w.imap.uids("INBOX"), [uid]);
		const row = await w.row(messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.abandonedMutation, MessageMutation.delete);
		await handleMessageCopy(copy, w.ctx(), 1);
		assert.equal(w.imap.uids("Projects", messageIdHeader).length, 1);
	});

	// The rebuild gave the mail another UID, and the event still names the one
	// that another mail has now.
	it("erases its own mail at its new uid when the delete is sent again after a rebuild", async () => {
		const a = await arrange({ permanent: true });
		const other = await renumbered(a);

		const uid = (await a.w.row(a.messageId))?.uid as number;
		await run(a, 1, { ...a.event, uid, uidValidity: 2 });

		assert.deepEqual(a.w.imap.uids("INBOX"), a.w.imap.uids("INBOX", other));
		assert.equal(await a.w.row(a.messageId), undefined);
	});

	it("gives back and lists again a row without a UID whose mail cannot be searched for", async () => {
		const a = await arrange({ permanent: true, unnamed: true });
		await client().message.clearBodyStorageKey(a.messageId);
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("INBOX", unnamedMail());
		a.w.imap.deliver("INBOX", unnamedMail());
		await rebuildSource(a);
		assert.equal((await a.w.row(a.messageId))?.uid, 0);

		await run(a);
		await a.w.sync(a.inboxId);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		const listed = await a.w.client.message.listAllByMailbox(a.inboxId);
		assert.deepEqual(
			listed.map(({ uid }) => uid).sort(),
			a.w.imap.uids("INBOX").sort(),
		);
		const [listing] = await a.w.threadRows(a.messageId);
		assert.equal(listing?.isDeleted, false);
		assert.ok(listing?.uid);
	});

	it("erases nothing for a row without a UID, and drops the row once sync lists the other mail", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("INBOX", mail(a.messageIdHeader, "[SPAM] test"));
		await rebuildSource(a);
		assert.equal((await a.w.row(a.messageId))?.uid, 0);

		await run(a);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.abandonedMutation, MessageMutation.delete);

		await a.w.sync(a.inboxId);
		await a.w.client.messageMove.deleteMessage(
			a.w.account.accountConfigId,
			a.messageId,
			a.w.account.accountId,
			{ permanent: true },
		);
		await run(a, 1, a.w.queued().at(-1) as unknown as MessageDeleteEvent);
		await search(a.w);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		const listed = await a.w.client.message.listAllByMailbox(a.inboxId);
		assert.deepEqual(
			listed.map(({ uid }) => uid),
			a.w.imap.uids("INBOX"),
		);
	});

	it("cleans up locally when another client already expunged it", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.empty("INBOX");
		a.w.imap.addFolder("[Gmail]", { attributes: ["\\Noselect"] });

		await run(a);
		await assertNotDeleted(a, MessageSyncStatus.failed);
		await search(a.w);

		assert.equal(await a.w.row(a.messageId), undefined);
		assert.ok(!a.w.imap.commands("EXAMINE").includes("EXAMINE [Gmail]"));
	});

	it("asks for the search again when an earlier attempt stopped before it did", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.empty("INBOX");
		a.w.refuseSends(new Error("the queue is down"));
		await assert.rejects(run(a), /the queue is down/);
		a.w.refuseSends(undefined);

		await run(a, 2);
		await search(a.w);

		assert.equal(await a.w.row(a.messageId), undefined);
	});

	// The mail is in no folder at the moment that folder is asked.
	it("keeps the row and its category when the mail moves to a folder already asked", async () => {
		const a = await arrange({ permanent: true });
		await client().message.update(a.messageId, {
			category: MessageCategory.newsletter,
		});
		const archive = await a.w.folder("Archive");
		await a.w.folder("Projects");
		a.w.imap.expunge("INBOX", a.uid);
		const passing = a.w.imap.deliver("Projects", mail(a.messageIdHeader));
		a.w.imap.justBefore.set("EXAMINE Projects", () => {
			a.w.imap.expunge("Projects", passing);
			a.w.imap.deliver("Archive", mail(a.messageIdHeader));
		});

		await run(a);
		await search(a.w);

		const row = await a.w.row(a.messageId);
		assert.equal(row?.mailboxId, archive.mailboxId);
		assert.equal(row?.category, MessageCategory.newsletter);
	});

	it("keeps the row when the server still holds the message after a failed expunge", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.failNext.EXPUNGE = new Error("Message not found (NONEXISTENT)");

		await assert.rejects(run(a), /NONEXISTENT/);

		assert.equal((await a.w.row(a.messageId))?.status, MessageStatus.deleting);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
	});

	// Issue #1734. Another client takes the message out of its folder while the
	// erase waits in the queue.
	it("erases nothing when the message left the folder, and sync shows it where it went", async () => {
		const a = await arrange({ permanent: true });
		await a.w.folder("Archive");
		const projects = await a.w.folder("Projects");
		a.w.imap.expunge("INBOX", a.uid);
		const movedTo = a.w.imap.deliver("Projects", mail(a.messageIdHeader));

		await run(a);
		await run(a);

		assert.deepEqual(a.w.imap.uids("Projects"), [movedTo]);
		await assertNotDeleted(a, MessageSyncStatus.failed);

		await sync(a, projects.mailboxId);
		assert.deepEqual(await a.w.threadRows(a.messageId), [
			{ mailboxId: projects.mailboxId, uid: movedTo, isDeleted: false },
		]);
	});

	it("keeps the row when the mail went to a folder Remit has no row for", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.expunge("INBOX", a.uid);
		a.w.imap.addFolder("Projects");
		const movedTo = a.w.imap.deliver("Projects", mail(a.messageIdHeader));

		await run(a);
		await assert.rejects(search(a.w), /in a folder without a row/);

		assert.deepEqual(a.w.imap.uids("Projects"), [movedTo]);
		await assertNotDeleted(a, MessageSyncStatus.failed);
	});

	it("keeps the row when the mail landed on the uid of another mail's stale row", async () => {
		const a = await arrange({ permanent: true });
		const projects = await a.w.folder("Projects");
		const other = await a.w.message(projects);
		a.w.imap.expunge("INBOX", a.uid);
		const movedTo = a.w.imap.deliver("Projects", mail(a.messageIdHeader));
		await client().message.transitionPlacement(
			other.messageId,
			{},
			{ uid: movedTo },
		);

		await run(a);
		await search(a.w);

		assert.ok(await a.w.row(a.messageId));
	});

	it("keeps the row when a folder cannot be asked for the message, on every attempt", async () => {
		const a = await arrange({ permanent: true });
		await a.w.folder("Projects");
		a.w.imap.expunge("INBOX", a.uid);

		await run(a);

		for (const receiveCount of [1, 2, 3]) {
			a.w.imap.failNext.EXAMINE = new Error("NONEXISTENT");
			await assert.rejects(search(a.w, receiveCount), /NONEXISTENT/);
			await assertNotDeleted(a, MessageSyncStatus.failed);
		}
	});

	it("finishes the delete when only another row's copy of the mail is left", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		const projects = await w.folder("Projects");
		const { messageId, uid, messageIdHeader } = await w.message(inbox);
		const copy = await w.message(projects, { messageIdHeader });
		assert.notEqual(copy.messageId, messageId);
		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			messageId,
			w.account.accountId,
			{ permanent: true },
		);
		w.imap.expunge("INBOX", uid);

		await handleMessageDelete(
			w.queued().at(-1) as unknown as MessageDeleteEvent,
			w.ctx(),
			1,
		);
		await search(w);

		assert.equal(await w.row(messageId), undefined);
		assert.equal((await w.row(copy.messageId))?.uid, copy.uid);
	});

	// A label keeps the row while another row lists a copy, so without this nobody
	// could ever clear it.
	it("clears labelled mail that is gone although a copy is listed, also when another search looked first", async () => {
		const w = await store.world();
		const { accountConfigId, accountId } = w.account;
		const inbox = await w.folder("INBOX");
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		const projects = await w.folder("Projects");
		const gone = [await w.message(inbox), await w.message(inbox)];
		const { labelId } = await w.client.label.create({
			accountConfigId,
			name: "Bills",
		});
		const copies: Array<{ messageId: string }> = [];
		for (const { messageId, messageIdHeader } of gone) {
			copies.push(await w.message(projects, { messageIdHeader }));
			await w.client.messageLabel.apply({
				accountConfigId,
				messageId,
				labelId,
			});
			await w.client.messageMove.deleteMessage(
				accountConfigId,
				messageId,
				accountId,
				{ permanent: true },
			);
		}
		w.imap.empty("INBOX");

		for (const type of ["MESSAGE_DELETE", "PLACEMENT_MOVE_PUSH"]) {
			for (const event of w.queued().filter((sent) => sent.type === type)) {
				await (type === "MESSAGE_DELETE"
					? handleMessageDelete(event as never, w.ctx(), 1)
					: handlePlacementMovePush(event as never, w.ctx(), 1));
			}
		}

		for (const { messageId } of gone) {
			assert.equal(await w.row(messageId), undefined);
		}
		assert.equal(w.imap.uids("Projects").length, 2);
		for (const { messageId } of copies) {
			assert.deepEqual(
				await w.client.messageLabel.listByMessageId(messageId),
				[],
				"the person erased that mail, so nothing of it goes to a copy",
			);
		}
	});

	// The server renumbered the folder and a sync took the new numbers over, so
	// the uid this erase was queued with is some other mail's by now.
	const renumbered = async (a: Arranged): Promise<string> => {
		a.w.imap.expunge("INBOX", a.uid);
		const other = "<another-mail@example.com>";
		a.w.imap.deliver("INBOX", mail(other));
		a.w.imap.deliver("INBOX", mail(a.messageIdHeader));
		a.w.imap.renumber("INBOX", 2);
		assert.deepEqual(a.w.imap.uids("INBOX", other), [a.uid]);
		await sync(a, a.inboxId);
		await sync(a, a.inboxId);
		return other;
	};

	const listedAt = async (a: Arranged): Promise<void> =>
		assert.deepEqual(await a.w.threadRows(a.messageId), [
			{
				mailboxId: a.inboxId,
				uid: a.w.imap.uids("INBOX", a.messageIdHeader)[0],
				isDeleted: false,
			},
		]);

	it("erases nothing by a uid from before the folder was renumbered", async () => {
		const a = await arrange({ permanent: true });
		await renumbered(a);

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await listedAt(a);
	});

	it("erases nothing for a row the renumbering missed", async () => {
		const a = await arrange({ permanent: true });
		await renumbered(a);
		await client().message.transitionPlacement(
			a.messageId,
			{},
			{
				uid: a.uid,
				status: MessageStatus.deleting,
				abandonedMutation: MessageMutation.delete,
			},
		);

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await assertNotDeleted(a);
	});

	// Asked for after the renumbering, so the UIDVALIDITY matches.
	it("erases nothing when the row's uid names another mail, and finds the right uid again", async () => {
		const a = await arrange({ permanent: true });
		await renumbered(a);
		await run(a);
		const stale = { uid: a.uid };
		const there = a.w.imap.folder("INBOX").messages.get(a.uid)?.raw;
		assert.ok(there);
		await client().message.update(a.messageId, {
			contentHash: contentHashOf(there),
		});
		await client().message.transitionPlacement(a.messageId, {}, stale);
		const listing = await client().threadMessage.getByMessageId(
			a.w.account.accountConfigId,
			a.messageId,
		);
		await client().threadMessage.update(
			listing.accountConfigId,
			listing.threadMessageId,
			stale,
			{ composites: listing },
		);
		await a.w.client.messageMove.deleteMessage(
			a.w.account.accountConfigId,
			a.messageId,
			a.w.account.accountId,
			{ permanent: true },
		);
		const event = a.w
			.queued()
			.findLast(
				(body) => body.type === "MESSAGE_DELETE",
			) as unknown as MessageDeleteEvent;
		assert.equal(event.uidValidity, 2);

		await run(a, 1, event);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await assertNotDeleted(a);
		await sync(a, a.inboxId);
		await listedAt(a);
	});

	it("erases nothing when the uid holds another delivery with the same Message-ID", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.expunge("INBOX", a.uid);
		const longer = Buffer.concat([mail(a.messageIdHeader), Buffer.from("!")]);
		a.w.imap.deliver("INBOX", longer, { uid: a.uid });

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		await assertNotDeleted(a);
	});

	it("erases nothing when the server does not show the mail it still holds", async () => {
		const a = await arrange({ permanent: true });
		a.w.imap.dropsFromNextFetch.add(a.uid);

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await assertNotDeleted(a);
		const inbox = await client().mailbox.get(a.w.account.accountId, a.inboxId);
		assert.equal(inbox.cursorState, MailboxCursorState.cursor_invalid);
	});

	it("erases a mail without a Message-ID by its content", async () => {
		const a = await arrange({ permanent: true, unnamed: true });

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		assert.equal(await a.w.row(a.messageId), undefined);
	});

	describe("of a mail without a Message-ID that left its folder before the delete ran", () => {
		it("keeps the row when another client moved the mail and the server added a header", async () => {
			const a = await arrange({ permanent: true, unnamed: true });
			await client().message.update(a.messageId, {
				category: MessageCategory.newsletter,
			});
			await a.w.folder("Archive");
			const [{ raw }] = a.w.imap.messages("INBOX");
			a.w.imap.expunge("INBOX", a.uid);
			a.w.imap.deliver(
				"Archive",
				Buffer.concat([Buffer.from("X-Filed-By: server\r\n"), raw]),
			);

			await run(a);

			assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
			await assertNotDeleted(a, MessageSyncStatus.failed);
			assert.equal(
				(await a.w.row(a.messageId))?.category,
				MessageCategory.newsletter,
			);
		});

		// Without a Message-ID only reading the folders proves that the mail is gone,
		// and that is no work for the account's line.
		it("gives the mail back with its category, and has every folder read", async () => {
			const a = await arrange({ permanent: true, unnamed: true });
			await client().message.update(a.messageId, {
				category: MessageCategory.newsletter,
			});
			await a.w.folder("Archive");
			a.w.imap.expunge("INBOX", a.uid);

			await run(a);

			await assertNotDeleted(a, MessageSyncStatus.failed);
			assert.equal(
				(await a.w.row(a.messageId))?.category,
				MessageCategory.newsletter,
			);
			assert.ok(
				a.w.queued().some(({ type }) => type === "PLACEMENT_MOVE_PUSH"),
			);
		});
	});

	it("gives back a mail without a Message-ID that is too large to compare", async () => {
		const a = await arrange({
			permanent: true,
			unnamed: true,
			body: "a".repeat(10 * 1024 * 1024),
		});

		await run(a);

		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		await assertNotDeleted(a);
	});

	it("erases no mail without a Message-ID that differs in its body alone", async () => {
		const a = await arrange({ permanent: true, unnamed: true });
		a.w.imap.expunge("INBOX", a.uid);
		a.w.imap.deliver("INBOX", unnamedMail("another"), { uid: a.uid });

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await assertNotDeleted(a);
	});

	it("gives back a mail without a Message-ID whose body was never stored", async () => {
		const a = await arrange({ permanent: true, unnamed: true });
		await client().message.clearBodyStorageKey(a.messageId);

		await run(a);

		assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
		await assertNotDeleted(a);
	});

	describe("when a newer delete of the same message has the row", () => {
		const NEWER_UID = 77;
		const takeOver = (a: Arranged) =>
			client().message.transitionPlacement(
				a.messageId,
				{},
				{
					mailboxId: a.trashId,
					uid: NEWER_UID,
					status: MessageStatus.deleting,
					syncStatus: MessageSyncStatus.pending,
					abandonedMutation: MessageMutation.delete,
				},
			);

		const assertNewerKept = async (a: Arranged): Promise<void> => {
			assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
			const row = await a.w.row(a.messageId);
			assert.equal(row?.status, MessageStatus.deleting);
			assert.equal(row?.syncStatus, MessageSyncStatus.pending);
			assert.equal(row?.mailboxId, a.trashId);
			assert.equal(row?.uid, NEWER_UID);
		};

		it("does nothing on a redelivery", async () => {
			const a = await arrange({ permanent: true });
			await takeOver(a);

			await run(a, 2);

			assert.equal(a.w.imap.connections, 0);
			await assertNewerKept(a);
		});

		it("erases nothing when it lost the row after it asked for the mail", async () => {
			const a = await arrange({ permanent: true });
			const scope = a.w.scope();
			const connection = await scope.getConnection();
			const fetch = connection.fetchMessages;
			connection.fetchMessages = async (uids) => {
				const rows = await fetch(uids);
				await takeOver(a);
				return rows;
			};

			await handleMessageDelete(
				a.event,
				a.w.ctx({ pool: a.w.connectVia(() => scope) }),
				1,
			);

			await assertNewerKept(a);
		});
	});

	// Before this release a permanent delete dropped the listing rows at once and
	// its event did not name the UIDVALIDITY.
	it("erases nothing for an event queued by the release before, and lists the same row again", async () => {
		const a = await arrange({ permanent: true });
		const { uidValidity: _, ...event } = a.event;
		await client().message.update(a.messageId, {
			category: MessageCategory.newsletter,
		});
		await client().message.transitionPlacement(
			a.messageId,
			{},
			{
				abandonedMutation: MessageMutation.none,
				originalMailboxId: a.trashId,
			},
		);
		await client().threadMessage.deleteMany(
			await client().threadMessage.findAllByMessageId(
				a.w.account.accountConfigId,
				a.messageId,
			),
		);

		await run(a, 1, event as MessageDeleteEvent);

		assert.equal(a.w.imap.connections, 0);
		const givenBack = await a.w.row(a.messageId);
		assert.equal(givenBack?.status, MessageStatus.active);
		assert.equal(givenBack?.syncStatus, MessageSyncStatus.abandoned);
		await sync(a, a.inboxId);
		await sync(a, a.inboxId);
		await listedAt(a);
		const listed = await a.w.row(a.messageId);
		assert.equal(listed?.category, MessageCategory.newsletter);
		assert.equal(listed?.originalMailboxId, a.trashId);
	});
});
