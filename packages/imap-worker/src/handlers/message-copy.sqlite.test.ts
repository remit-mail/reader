import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { abandonedMutationOf } from "@remit/data-ports";
import {
	ConnectionState,
	MailboxCursorState,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { REFUSED_SYNC_STATUS } from "@remit/mailbox-service";
import type {
	MessageCopyEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
} from "../events.js";
import {
	mail,
	openStore,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { handleMessageCopy } from "./message-copy.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	copyId: string;
	sourceMessageId: string;
	uid: number;
	messageIdHeader: string;
	inboxId: string;
	projectsId: string;
	event: MessageCopyEvent;
}

/** A message in INBOX, copied to Projects through the service the API calls. */
const arrange = async (
	options: { olderCopyInProjects?: boolean; unnamed?: boolean } = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const projects = await w.folder("Projects");
	const seeded = options.unnamed
		? await w.unnamedMessage(inbox)
		: await w.message(inbox);
	if (options.olderCopyInProjects) {
		w.imap.deliver("Projects", mail(seeded.messageIdHeader));
	}

	const copyId = await w.client.messageMove.copyMessage(
		w.account.accountConfigId,
		seeded.messageId,
		projects.mailboxId,
		w.account.accountId,
	);
	const event = w
		.queued()
		.find(
			(body) => body.type === "MESSAGE_COPY",
		) as unknown as MessageCopyEvent;
	assert.ok(event, "the copy enqueued a MESSAGE_COPY");

	return {
		w,
		copyId,
		sourceMessageId: seeded.messageId,
		uid: seeded.uid,
		messageIdHeader: seeded.messageIdHeader,
		inboxId: inbox.mailboxId,
		projectsId: projects.mailboxId,
		event,
	};
};

const run = (a: Arranged, receiveCount = 1) =>
	handleMessageCopy(a.event, a.w.ctx(), receiveCount);

/** The copy is in no list, the app reads again, and the original says why. */
const assertNotMade = async (a: Arranged): Promise<void> => {
	assert.equal(await a.w.row(a.copyId), undefined);
	assert.deepEqual(await a.w.threadRows(a.copyId), []);
	assert.ok(await a.w.undoneAt());
	const original = await a.w.row(a.sourceMessageId);
	assert.ok(original);
	assert.equal(original.status, MessageStatus.active);
	assert.equal(abandonedMutationOf(original), MessageMutation.copy);
};

describe("a message copy", () => {
	it("lands at the destination, leaves the source alone and settles the copy row", async () => {
		const a = await arrange();
		const original = await a.w.row(a.sourceMessageId);

		await run(a);

		assert.deepEqual(await a.w.row(a.sourceMessageId), original);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		const [copyUid] = a.w.imap.uids("Projects", a.messageIdHeader);
		const row = await a.w.row(a.copyId);
		assert.equal(row?.mailboxId, a.projectsId);
		assert.equal(row?.uid, copyUid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.synced);
	});

	it("refuses a job without version 3 and gives the copy up, also while the account must sign in again", async () => {
		const a = await arrange();
		const { schemaVersion: _, ...unversioned } = a.event;
		await a.w.client.account.update(a.w.account.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});

		await handleMessageCopy(
			unversioned as unknown as MessageCopyEvent,
			a.w.ctx(),
			1,
		);

		assert.equal(a.w.imap.connections, 0);
		await assertNotMade(a);
		assert.equal(
			a.w.logs.filter(
				(line) => line.fields.alert === "message_copy_unconfirmed",
			).length,
			1,
		);
	});

	it("leaves no copy row in a deleted destination mailbox when it refuses a job", async () => {
		const a = await arrange();
		const { schemaVersion: _, ...unversioned } = a.event;
		await a.w.client.account.update(a.w.account.accountId, {
			connectionState: ConnectionState.ReauthRequired,
		});
		await a.w.client.mailbox.delete(a.w.account.accountId, a.projectsId);

		await handleMessageCopy(
			unversioned as unknown as MessageCopyEvent,
			a.w.ctx(),
			1,
		);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(await a.w.row(a.copyId), undefined);
		assert.deepEqual(await a.w.threadRows(a.copyId), []);
	});

	it("copies to the folder's current path when a rename lands while the credentials are resolved", async () => {
		const a = await arrange();
		const { accountId } = a.w.account;
		const { secrets } = a.w.client;
		const client = {
			...a.w.client,
			secrets: {
				...secrets,
				decrypt: async (payload: Parameters<typeof secrets.decrypt>[0]) => {
					await a.w.imap.connection().renameMailbox("Projects", "Plans");
					await a.w.client.mailbox.update(accountId, a.projectsId, {
						fullPath: "Plans",
					});
					return secrets.decrypt(payload);
				},
			},
		} as World["client"];

		await handleMessageCopy(a.event, a.w.ctx({ client }), 1);

		const [copyUid] = a.w.imap.uids("Plans", a.messageIdHeader);
		assert.ok(copyUid);
		assert.equal(a.w.imap.hasFolder("Projects"), false);
		assert.equal((await a.w.row(a.copyId))?.uid, copyUid);
	});

	it("settles on the copy this event made when the server sends no COPYUID", async () => {
		const a = await arrange({ olderCopyInProjects: true });
		a.w.imap.uidplus = false;

		await run(a);

		const copies = a.w.imap.uids("Projects", a.messageIdHeader);
		assert.equal(copies.length, 2);
		assert.equal((await a.w.row(a.copyId))?.uid, Math.max(...copies));
	});

	it("reconciles the copy row away when the destination does not hold the copy", async () => {
		const a = await arrange();
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("COPY");

		await run(a);

		await assertNotMade(a);
		assert.equal(
			a.w.logs.filter(
				(line) => line.fields.metric === "message_copy_not_landed",
			).length,
			1,
		);
	});

	// COPY has no source-side effect, so a second one is a duplicate the user
	// then has to find and delete.
	it("never copies twice when a redelivery finds the copy already landed", async () => {
		const a = await arrange();
		a.w.imap.deliver("Projects", mail(a.messageIdHeader));

		await run(a, 2);

		assert.deepEqual(a.w.imap.commands("COPY"), []);
		assert.equal(a.w.imap.uids("Projects", a.messageIdHeader).length, 1);
		assert.equal((await a.w.row(a.copyId))?.status, MessageStatus.active);
	});

	it("makes one copy of a mail without a Message-ID when it is asked twice", async () => {
		const a = await arrange({ unnamed: true });
		await a.w.client.messageMove.copyMessage(
			a.w.account.accountConfigId,
			a.sourceMessageId,
			a.projectsId,
			a.w.account.accountId,
		);

		await run(a);
		await run(a);

		assert.equal(a.w.imap.commands("COPY").length, 1);
		assert.equal((await a.w.row(a.copyId))?.status, MessageStatus.active);
	});

	it("finds the copy of a mail without a Message-ID after the server's answer was lost", async () => {
		const a = await arrange({ unnamed: true });
		a.w.imap.deliver("Projects", unnamedMail(), { uid: 7 });
		a.w.imap.deliver("Projects", unnamedMail("another"), { uid: 8 });

		await run(a, 2);

		assert.deepEqual(a.w.imap.commands("COPY"), []);
		const row = await a.w.row(a.copyId);
		assert.equal(row?.uid, 7);
		assert.equal(row?.status, MessageStatus.active);
	});

	// The copy may have landed and been rewritten by the server. A second COPY
	// would then be a duplicate, and binding to it could name another mail.
	it("gives a redelivered copy up when the destination holds the mail with other content", async () => {
		const a = await arrange();
		a.w.imap.deliver("Projects", mail(a.messageIdHeader, "[SPAM] test"));

		await run(a, 2);

		assert.deepEqual(a.w.imap.commands("COPY"), []);
		await assertNotMade(a);
	});

	// The rebuild gave the original another UID, and the event still names the
	// one that another mail has now.
	it("copies its own original when the folder was renumbered after the copy was queued", async () => {
		const a = await arrange();
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("INBOX", mail("<other@example.com>"), { uid: a.uid });
		a.w.imap.deliver("INBOX", mail(a.messageIdHeader));
		a.w.imap.setUidValidity("INBOX", 2);
		// One round notices the new UIDVALIDITY, and the next renumbers the rows.
		await a.w.sync(a.inboxId);
		await a.w.sync(a.inboxId);

		await run(a);

		const copies = a.w.imap.messages("Projects");
		assert.deepEqual(
			copies.map((copy) => copy.messageIdHeader),
			[a.messageIdHeader],
		);
		assert.equal((await a.w.row(a.copyId))?.uid, copies[0]?.uid);
	});

	it("copies nothing when the original has left its folder", async () => {
		const a = await arrange();
		await a.w.client.message.updateUid(a.sourceMessageId, 9, a.projectsId);

		await run(a);

		assert.deepEqual(a.w.imap.commands("COPY"), []);
		assert.equal(await a.w.row(a.copyId), undefined);
	});

	it("issues nothing when a redelivery finds the copy already settled", async () => {
		const a = await arrange();
		await run(a);
		const commands = a.w.imap.log.length;

		await run(a);

		assert.equal(a.w.imap.log.length, commands);
	});

	it("creates a destination the server does not have and redelivers", async () => {
		const a = await arrange();
		a.w.imap.removeFolder("Projects");

		await assert.rejects(run(a), /TRYCREATE/);

		assert.deepEqual(a.w.imap.commands("CREATE"), ["CREATE Projects"]);
	});

	it("gives the copy up when the source message is gone on the server", async () => {
		const a = await arrange();
		a.w.imap.failNext.COPY = new Error("Message not found (NONEXISTENT)");

		await run(a);

		await assertNotMade(a);
	});

	it("marks the copy failed and redelivers when the connection drops", async () => {
		const a = await arrange();
		a.w.imap.failNext.COPY = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		assert.equal(
			(await a.w.row(a.copyId))?.syncStatus,
			MessageSyncStatus.failed,
		);
	});

	it("settles on the destination's copy at the ceiling instead of dead-lettering", async () => {
		const a = await arrange();
		a.w.imap.deliver("Projects", mail(a.messageIdHeader));
		a.w.imap.failNext.COPY = new Error("Connection reset");

		await run(a, 3);

		const [copyUid] = a.w.imap.uids("Projects", a.messageIdHeader);
		const row = await a.w.row(a.copyId);
		assert.equal(row?.uid, copyUid);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("reconciles the copy row away at the ceiling when nothing reached the destination", async () => {
		const a = await arrange();
		a.w.imap.failNext.COPY = new Error("Connection reset");

		await run(a, 3);

		await assertNotMade(a);
	});

	it("reconciles the copy row away without connecting when the destination mailbox was deleted", async () => {
		const a = await arrange();
		await a.w.client.mailbox.delete(a.w.account.accountId, a.projectsId);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(await a.w.row(a.copyId), undefined);
	});

	it("reconciles the copy row away without connecting while the source cursor is rebuilding", async () => {
		const a = await arrange();
		await a.w.client.mailbox.update(a.w.account.accountId, a.inboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(await a.w.row(a.copyId), undefined);
	});

	it("copies nothing when the source's UIDVALIDITY changed under it", async () => {
		const a = await arrange();
		a.w.imap.setUidValidity("INBOX", 2);

		await run(a);

		assert.deepEqual(a.w.imap.commands("COPY"), []);
		assert.equal(await a.w.row(a.copyId), undefined);
	});

	it("acks without connecting when the source mailbox was deleted", async () => {
		const a = await arrange();
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inboxId);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});
});

describe("a copy that was not made", () => {
	const ask = (a: Arranged): Promise<string> =>
		a.w.client.messageMove.copyMessage(
			a.w.account.accountConfigId,
			a.sourceMessageId,
			a.projectsId,
			a.w.account.accountId,
		);
	const next = <T>(a: Arranged): T => a.w.queued().at(-1) as T;
	const giveUp = async (a: Arranged): Promise<void> => {
		a.w.imap.failNext.COPY = new Error("Connection reset");
		await run(a, 3);
	};

	// The server can't say whether such a mail arrived, so one lost answer ends the
	// first request.
	it("is made when it is asked for again, also of a mail without a Message-ID", async () => {
		const a = await arrange({ unnamed: true });
		a.w.imap.deliver("Projects", unnamedMail("another"));
		a.w.imap.failNext.COPY = new Error("Connection reset");
		await assert.rejects(run(a), /Connection reset/);
		await run(a, 2);
		await assertNotMade(a);

		assert.equal(await ask(a), a.copyId);
		assert.equal(
			(await a.w.row(a.sourceMessageId))?.abandonedMutation,
			MessageMutation.none,
		);
		await handleMessageCopy(next(a), a.w.ctx(), 1);

		const copy = await a.w.row(a.copyId);
		assert.equal(copy?.status, MessageStatus.active);
		assert.ok(a.w.imap.uids("Projects").includes(copy?.uid ?? 0));
		assert.equal((await a.w.threadRows(a.copyId))[0]?.uid, copy?.uid);
	});

	it("is made when it is asked for again after an earlier version gave it up, which left its row", async () => {
		const a = await arrange();
		await a.w.client.message.transitionPlacement(
			a.copyId,
			{},
			{
				status: MessageStatus.deleted,
				syncStatus: MessageSyncStatus.abandoned,
				abandonedMutation: MessageMutation.copy,
			},
		);

		await ask(a);
		await handleMessageCopy(next(a), a.w.ctx(), 1);

		const copy = await a.w.row(a.copyId);
		assert.equal(copy?.status, MessageStatus.active);
		assert.deepEqual(a.w.imap.uids("Projects"), [copy?.uid]);
	});

	// The hourly repair sends the job again after its last attempt.
	it("still shows when the last attempt is cut off, and a permanent delete waits for that", async (t) => {
		const a = await arrange();
		await a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.sourceMessageId],
			a.w.account.accountId,
			{ permanent: true },
		);
		const erase = next<MessageDeleteEvent>(a);
		const { message } = a.w.client;
		const transition = message.transitionPlacement.bind(message);
		const cutOff = t.mock.method(
			message,
			"transitionPlacement",
			(...args: Parameters<typeof transition>) =>
				args[0] === a.sourceMessageId
					? Promise.reject(new Error("cut off"))
					: transition(...args),
		);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("COPY");
		await assert.rejects(run(a, 3), /cut off/);
		cutOff.mock.restore();

		await handleMessageDelete(erase, a.w.ctx(), 1);
		await run(a);

		await assertNotMade(a);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		assert.equal(a.w.imap.commands("COPY").length, 1);
	});

	it("still shows after the folder of the original was read and renumbered", async () => {
		const a = await arrange();
		a.w.imap.setUidValidity("INBOX", 2);
		await run(a);

		await a.w.sync(a.inboxId);
		await a.w.sync(a.inboxId);

		await assertNotMade(a);
	});

	it("shows in the new folder when the original is on its way there", async () => {
		const a = await arrange();
		const archive = await a.w.folder("Archive");
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.sourceMessageId,
			archive.mailboxId,
			a.w.account.accountId,
			a.inboxId,
		);
		const move = next<MessageMoveEvent>(a);

		await giveUp(a);
		await handleMessageMove(move, a.w.ctx(), 1);

		await assertNotMade(a);
		assert.equal(
			(await a.w.row(a.sourceMessageId))?.mailboxId,
			archive.mailboxId,
		);
	});

	it("shows in the folder that another program moved the original to", async () => {
		const a = await arrange();
		const archive = await a.w.folder("Archive");
		a.w.imap.expunge("INBOX", a.uid);
		a.w.imap.deliver("Archive", mail(a.messageIdHeader));

		await run(a);
		await a.w.sync(archive.mailboxId);

		await assertNotMade(a);
		assert.equal(
			(await a.w.row(a.sourceMessageId))?.mailboxId,
			archive.mailboxId,
		);
	});

	it("still shows when a move of the original goes back without a refusal", async () => {
		const a = await arrange();
		const archive = await a.w.folder("Archive");
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.sourceMessageId,
			archive.mailboxId,
			a.w.account.accountId,
			a.inboxId,
		);
		const move = next<MessageMoveEvent>(a);
		a.w.imap.setUidValidity("INBOX", 2);

		await run(a);
		await handleMessageMove(move, a.w.ctx(), 1);

		await assertNotMade(a);
		assert.equal((await a.w.row(a.sourceMessageId))?.mailboxId, a.inboxId);
	});

	it("keeps the original in its folder when a permanent delete of it waits", async () => {
		const a = await arrange();
		await a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.sourceMessageId],
			a.w.account.accountId,
			{ permanent: true },
		);
		const erase = next<MessageDeleteEvent>(a);

		await giveUp(a);
		await handleMessageDelete(erase, a.w.ctx(), 1);

		await assertNotMade(a);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		assert.deepEqual(await a.w.threadRows(a.sourceMessageId), [
			{ mailboxId: a.inboxId, uid: a.uid, isDeleted: false },
		]);
	});

	it("shows on an original whose own move was refused before", async () => {
		const a = await arrange();
		await a.w.client.message.transitionPlacement(
			a.sourceMessageId,
			{},
			{
				syncStatus: REFUSED_SYNC_STATUS,
				abandonedMutation: MessageMutation.move,
			},
		);

		await giveUp(a);

		await assertNotMade(a);
	});

	// The search reads that mark to know what the person asked for.
	it("leaves an original alone whose own move has no answer yet", async () => {
		const a = await arrange();
		const unanswered = {
			syncStatus: MessageSyncStatus.failed,
			abandonedMutation: MessageMutation.move,
		};
		await a.w.client.message.transitionPlacement(
			a.sourceMessageId,
			{},
			unanswered,
		);

		await giveUp(a);

		assert.partialDeepStrictEqual(await a.w.row(a.sourceMessageId), unanswered);
	});
});

describe("a copy asked for again after the first one moved on", () => {
	const ask = (a: Arranged): Promise<string> =>
		a.w.client.messageMove.copyMessage(
			a.w.account.accountConfigId,
			a.sourceMessageId,
			a.projectsId,
			a.w.account.accountId,
		);
	const next = <T>(a: Arranged): T => a.w.queued().at(-1) as T;
	const startMove = async (
		a: Arranged,
		messageId: string,
	): Promise<{ archiveId: string; move: MessageMoveEvent }> => {
		const { mailboxId } = await a.w.folder(`Archive-${messageId}`);
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			messageId,
			mailboxId,
			a.w.account.accountId,
			a.projectsId,
		);
		return { archiveId: mailboxId, move: next(a) };
	};
	const moveOn = async (a: Arranged, messageId: string): Promise<string> => {
		const { archiveId, move } = await startMove(a, messageId);
		await handleMessageMove(move, a.w.ctx(), 1);
		assert.equal((await a.w.row(messageId))?.mailboxId, archiveId);
		return archiveId;
	};
	const makeAgain = async (a: Arranged): Promise<string> => {
		const copyId = await ask(a);
		await handleMessageCopy(next(a), a.w.ctx(), 1);
		return copyId;
	};

	it("is made once when it is asked twice, and the first stays as it was", async () => {
		const a = await arrange();
		await run(a);
		await moveOn(a, a.copyId);
		const { accountConfigId } = a.w.account;
		const { labelId } = await a.w.client.label.create({
			accountConfigId,
			name: "Kept",
			color: "Blue",
		});
		await a.w.client.messageLabel.apply({
			accountConfigId,
			messageId: a.copyId,
			labelId,
		});
		const readFirst = () =>
			Promise.all([
				a.w.row(a.copyId),
				a.w.threadRows(a.copyId),
				a.w.client.messageLabel.listByMessageId(a.copyId),
			]);
		const first = await readFirst();

		const secondId = await ask(a);
		const job = next<MessageCopyEvent>(a);
		assert.equal(await ask(a), secondId);
		await handleMessageCopy(job, a.w.ctx(), 1);
		await handleMessageCopy(next(a), a.w.ctx(), 1);

		assert.notEqual(secondId, a.copyId);
		const second = await a.w.row(secondId);
		assert.equal(second?.status, MessageStatus.active);
		assert.deepEqual(a.w.imap.uids("Projects"), [second?.uid]);
		assert.deepEqual(await readFirst(), first);
		assert.equal(await ask(a), secondId);
	});

	it("is not made a third time when the first is erased and the second is still there", async () => {
		const a = await arrange();
		await run(a);
		await moveOn(a, a.copyId);
		const secondId = await makeAgain(a);
		await a.w.client.message.delete(a.copyId, "Gone");

		assert.equal(await makeAgain(a), secondId);

		assert.equal(a.w.imap.uids("Projects").length, 1);
	});

	it("leaves the first on its way when the job of a second click runs late", async () => {
		const a = await arrange();
		await ask(a);
		const late = next<MessageCopyEvent>(a);
		await run(a);
		const { archiveId, move } = await startMove(a, a.copyId);

		await handleMessageCopy(late, a.w.ctx(), 1);
		await handleMessageMove(move, a.w.ctx(), 1);

		assert.equal(a.w.imap.commands("COPY").length, 1);
		assert.deepEqual(a.w.imap.uids("Projects"), []);
		assert.equal((await a.w.row(a.copyId))?.mailboxId, archiveId);
	});

	it("is not taken for the first, whose move still waits, when it is tried again", async () => {
		const a = await arrange();
		await run(a);
		const { archiveId, move } = await startMove(a, a.copyId);
		const secondId = await ask(a);
		const copy = next<MessageCopyEvent>(a);
		a.w.imap.failNext.COPY = new Error("Connection reset");
		await assert.rejects(handleMessageCopy(copy, a.w.ctx(), 1));

		await handleMessageCopy(copy, a.w.ctx(), 2);
		await handleMessageMove(move, a.w.ctx(), 1);

		assert.equal((await a.w.row(a.copyId))?.mailboxId, archiveId);
		const second = await a.w.row(secondId);
		assert.deepEqual(a.w.imap.uids("Projects"), [second?.uid]);
	});

	it("keeps the first on its way back when a try of that move failed", async () => {
		const a = await arrange();
		await run(a);
		const archiveId = await moveOn(a, a.copyId);
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.copyId,
			a.projectsId,
			a.w.account.accountId,
			archiveId,
		);
		a.w.imap.failNext.MOVE = new Error("Connection reset");
		await assert.rejects(handleMessageMove(next(a), a.w.ctx(), 1));
		const before = await a.w.row(a.copyId);
		assert.equal(before?.syncStatus, MessageSyncStatus.failed);

		await assert.rejects(ask(a), { statusCode: 409 });

		assert.deepEqual(await a.w.row(a.copyId), before);
	});

	it("keeps the original until the copy is made", async () => {
		const a = await arrange();
		await run(a);
		await moveOn(a, a.copyId);
		const secondId = await ask(a);
		const copy = next<MessageCopyEvent>(a);
		await a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.sourceMessageId],
			a.w.account.accountId,
			{ permanent: true },
		);

		await handleMessageDelete(next(a), a.w.ctx(), 1);
		await handleMessageCopy(copy, a.w.ctx(), 1);

		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		assert.equal((await a.w.row(secondId))?.status, MessageStatus.active);
	});

	it("is made when a permanent delete of the first still waits", async () => {
		const a = await arrange();
		await run(a);
		await a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.copyId],
			a.w.account.accountId,
			{ permanent: true },
		);
		const erase = next<MessageDeleteEvent>(a);
		const secondId = await ask(a);
		assert.equal(await ask(a), secondId);

		await handleMessageDelete(erase, a.w.ctx(), 1);
		await handleMessageCopy(next(a), a.w.ctx(), 1);

		assert.equal(await a.w.row(a.copyId), undefined);
		const second = await a.w.row(secondId);
		assert.equal(second?.status, MessageStatus.active);
		assert.deepEqual(a.w.imap.uids("Projects"), [second?.uid]);
	});

	it("is refused when ten copies made there are all in other folders", async () => {
		const a = await arrange();
		await run(a);
		await moveOn(a, a.copyId);
		for (let made = 1; made < 10; made += 1) {
			await moveOn(a, await makeAgain(a));
		}
		const other = await a.w.message(await a.w.folder("Work"));
		const queued = a.w.queued().length;

		await assert.rejects(
			a.w.client.messageMove.copyMessages(
				a.w.account.accountConfigId,
				[other.messageId, a.sourceMessageId],
				a.projectsId,
				a.w.account.accountId,
			),
			{ statusCode: 409 },
		);

		assert.equal(a.w.queued().length, queued);
		assert.deepEqual(
			await a.w.client.message.listAllByMailbox(a.projectsId),
			[],
		);
	});
});

describe("a fresh copy acted on before the server confirms it", () => {
	const isMove = (
		body: Record<string, unknown>,
	): body is Record<string, unknown> & MessageMoveEvent =>
		body.type === "MESSAGE_MOVE";
	const isDelete = (
		body: Record<string, unknown>,
	): body is Record<string, unknown> & MessageDeleteEvent =>
		body.type === "MESSAGE_DELETE";

	it("waits for the copy to settle, then moves the copy and leaves the original", async () => {
		const a = await arrange();

		const moving = a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.copyId,
			a.inboxId,
			a.w.account.accountId,
			a.projectsId,
		);
		await run(a);
		await moving;
		const [copyUid] = a.w.imap.uids("Projects", a.messageIdHeader);
		const event = a.w.queued().find(isMove);
		assert.ok(event, "the move enqueued a MESSAGE_MOVE");
		assert.equal(event.uid, copyUid);

		await handleMessageMove(event, a.w.ctx(), 1);

		assert.deepEqual(a.w.imap.uids("Projects", a.messageIdHeader), []);
		assert.equal(a.w.imap.uids("INBOX", a.messageIdHeader).length, 2);
		const row = await a.w.row(a.copyId);
		assert.equal(row?.mailboxId, a.inboxId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal((await a.w.row(a.sourceMessageId))?.uid, a.uid);
	});

	it("waits for the copy to settle, then expunges the copy and leaves the original", async () => {
		const a = await arrange();

		const deleting = a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.copyId],
			a.w.account.accountId,
			{ permanent: true },
		);
		await run(a);
		assert.deepEqual((await deleting).refusedMessageIds, []);
		const event = a.w.queued().find(isDelete);
		assert.ok(event, "the delete enqueued a MESSAGE_DELETE");

		await handleMessageDelete(event, a.w.ctx(), 1);

		assert.deepEqual(a.w.imap.uids("Projects", a.messageIdHeader), []);
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.uid]);
		assert.equal(await a.w.row(a.copyId), undefined);
		assert.equal((await a.w.row(a.sourceMessageId))?.mailboxId, a.inboxId);
	});
});
