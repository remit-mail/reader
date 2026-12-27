/**
 * A mail that another program took out of its folder while Remit's own move or
 * delete of it waited: the job ends at once, and a job of its own looks for the
 * mail in every folder (#1972).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import {
	MailboxSpecialUse,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { IImapConnection } from "@remit/mailbox-service";
import { REFUSED_SYNC_STATUS } from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import { createConnectionPool } from "../connection-pool.js";
import type {
	FlagPushEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
	SyncMailboxesEvent,
	SyncMessageBodyEvent,
	SyncMessagesEvent,
} from "../events.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { handleFlagPush } from "./flag-push.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessageBody } from "./sync-message-body.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	archive: MailboxItem;
	projects: MailboxItem;
	message: SeededMessage;
}

/** A mail in INBOX, and `Archive` to move it to. `Projects` is where another program may put it. */
const arrange = async (
	seed: (w: World, inbox: MailboxItem) => Promise<SeededMessage> = (w, inbox) =>
		w.message(inbox),
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const archive = await w.folder("Archive");
	const projects = await w.folder("Projects");
	return { w, inbox, archive, projects, message: await seed(w, inbox) };
};

const last = <T>(w: World, type: string): T => {
	const event = w.queued().findLast((body) => body.type === type);
	assert.ok(event, `a ${type} was enqueued`);
	return event as T;
};

const move = async (
	{ w, inbox, archive }: Arranged,
	{ messageId }: SeededMessage,
): Promise<MessageMoveEvent> => {
	await w.client.messageMove.moveMessage(
		w.account.accountConfigId,
		messageId,
		archive.mailboxId,
		w.account.accountId,
		inbox.mailboxId,
	);
	return last<MessageMoveEvent>(w, "MESSAGE_MOVE");
};

/** The mail has left INBOX, and Remit's move of it has given its row back. */
const giveBack = async (a: Arranged, message = a.message): Promise<void> => {
	const event = await move(a, message);
	if (a.w.imap.uids("INBOX").includes(message.uid)) {
		a.w.imap.expunge("INBOX", message.uid);
	}
	await handleMessageMove(event, a.w.ctx(), 1);
};

const search = (
	{ w }: Arranged,
	receiveCount = 1,
	messageId?: string,
	ctx = w.ctx(),
): Promise<void> => {
	const event = last<PlacementMovePushEvent>(w, "PLACEMENT_MOVE_PUSH");
	return handlePlacementMovePush(
		messageId ? { ...event, messageId } : event,
		ctx,
		receiveCount,
	);
};

const pushes = (w: World): number =>
	w.queued().filter((body) => body.type === "PLACEMENT_MOVE_PUSH").length;

const assertGivenBack = async (
	{ w, inbox, message }: Arranged,
	mutation: string = MessageMutation.move,
	syncStatus: string = MessageSyncStatus.failed,
): Promise<void> => {
	const row = await w.row(message.messageId);
	assert.equal(row?.mailboxId, inbox.mailboxId);
	assert.equal(row?.uid, message.uid);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(row?.syncStatus, syncStatus);
	assert.equal(row?.abandonedMutation, mutation);
	assert.deepEqual(await w.threadRows(message.messageId), [
		{ mailboxId: inbox.mailboxId, uid: message.uid, isDeleted: false },
	]);
};

/** Given back, and its search ended in doubt. */
const assertAnswered = (a: Arranged): Promise<void> =>
	assertGivenBack(a, MessageMutation.move, MessageSyncStatus.abandoned);

const assertFollowed = async (
	{ w, message }: Arranged,
	mailbox: MailboxItem,
	uid: number,
): Promise<void> => {
	const row = await w.row(message.messageId);
	assert.equal(row?.mailboxId, mailbox.mailboxId);
	assert.equal(row?.uid, uid);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(row?.abandonedMutation, MessageMutation.none);
	assert.deepEqual(await w.threadRows(message.messageId), [
		{ mailboxId: mailbox.mailboxId, uid, isDeleted: false },
	]);
};

describe("a move or delete of a mail that another program took", () => {
	it("ends a move at once, so the next one goes through", async () => {
		const a = await arrange();
		const next = await a.w.message(a.inbox);
		const label = await a.w.client.label.create({
			accountConfigId: a.w.account.accountConfigId,
			name: "Bills",
		});
		await a.w.client.messageLabel.apply({
			accountConfigId: a.w.account.accountConfigId,
			messageId: a.message.messageId,
			labelId: label.labelId,
		});

		await giveBack(a);

		await assertGivenBack(a);
		assert.equal(
			(await a.w.client.messageLabel.listByMessageId(a.message.messageId))
				.length,
			1,
		);
		assert.equal(pushes(a.w), 1);
		assert.equal(await a.w.undoneAt(), undefined);

		await handleMessageMove(await move(a, next), a.w.ctx(), 1);
		assert.deepEqual(a.w.imap.uids("Archive", next.messageIdHeader).length, 1);
	});

	it("ends a delete to Trash at once", async () => {
		const a = await arrange();
		await a.w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		await a.w.client.messageMove.deleteMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.w.account.accountId,
		);
		const event = last<MessageDeleteEvent>(a.w, "MESSAGE_DELETE");
		a.w.imap.empty("INBOX");

		await handleMessageDelete(event, a.w.ctx(), 1);
		await assertGivenBack(a, MessageMutation.delete);
		assert.equal(pushes(a.w), 1);

		await handleMessageDelete(event, a.w.ctx(), 2);
		await assertGivenBack(a, MessageMutation.delete);
		assert.equal(pushes(a.w), 2);
	});

	it("asks for the search again when the attempt before stopped halfway", async () => {
		const a = await arrange();
		const event = await move(a, a.message);
		a.w.imap.empty("INBOX");
		await handleMessageMove(event, a.w.ctx(), 1);

		await handleMessageMove(event, a.w.ctx(), 2);

		await assertGivenBack(a);
		assert.equal(pushes(a.w), 2);
	});

	// imapflow answers a SELECT of the open folder from what it knows.
	it("asks the server, not a session that had the folder open", async () => {
		const a = await arrange();
		const event = await move(a, a.message);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");
		const server = a.w.imap.connection();
		await server.openBox("INBOX");
		const [served] = await server.fetchMessages([a.message.uid]);
		assert.ok(served);
		let isStale = true;
		const connection: IImapConnection = {
			...server,
			openBox: (path, readOnly, reselect) => {
				if (reselect) isStale = false;
				return server.openBox(path, readOnly);
			},
			fetchMessages: async (uids) =>
				isStale ? [served] : server.fetchMessages(uids),
			fetchMessageBodies: (uids) => server.fetchMessageBodies(uids),
		};
		a.w.imap.empty("INBOX");
		const pool = a.w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		}));

		await handleMessageMove(event, a.w.ctx({ pool }), 1);

		assert.equal(pushes(a.w), 1);
	});
});

describe("the search for a departed mail", () => {
	it("lets the row follow the mail to a third folder, and changes nothing on the server", async () => {
		const a = await arrange();
		await a.w.client.message.update(a.message.messageId, {
			category: MessageCategory.newsletter,
		});
		const before = await a.w.client.threadMessage.findByMessageId(
			a.w.account.accountConfigId,
			a.message.messageId,
		);
		await giveBack(a);
		const movedTo = a.w.imap.deliver(
			"Projects",
			mail(a.message.messageIdHeader),
		);
		a.w.imap.store("Projects", [movedTo], ["\\Seen"]);
		a.w.imap.log.length = 0;

		await search(a);

		await assertFollowed(a, a.projects, movedTo);
		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.category, MessageCategory.newsletter);
		assert.equal(row?.originalMailboxId, a.inbox.mailboxId);
		const listed = await a.w.client.threadMessage.findByMessageId(
			a.w.account.accountConfigId,
			a.message.messageId,
		);
		assert.equal(listed?.threadId, before?.threadId);
		assert.equal(listed?.isRead, true);
		for (const verb of ["SELECT", "MOVE", "STORE", "EXPUNGE"] as const) {
			assert.deepEqual(a.w.imap.commands(verb), []);
		}
		assert.ok(await a.w.undoneAt());
		assert.equal(
			last<SyncMessageBodyEvent>(a.w, "SYNC_MESSAGE_BODY").mailboxId,
			a.projects.mailboxId,
		);
	});

	// Where folders are labels, sync lists a mail once and passes its other UIDs.
	it("finds a mail that sync has passed already under a second label", async () => {
		const a = await arrange();
		await a.w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		const passed = a.w.imap.deliver(
			"Projects",
			mail(a.message.messageIdHeader),
		);
		await a.w.sync(a.projects.mailboxId);
		assert.deepEqual(
			await a.w.client.message.listAllByMailbox(a.projects.mailboxId),
			[],
		);
		await giveBack(a);

		await search(a);

		await assertFollowed(a, a.projects, passed);
	});

	it("takes a real folder before a view, and the view when nothing else has the mail", async () => {
		const seeds = async () => {
			const a = await arrange();
			a.w.imap.addFolder("[Gmail]/All Mail", {
				attributes: ["\\All"],
				uidValidity: 1,
			});
			return a;
		};
		const viewOnly = await arrange();
		const allMail = await viewOnly.w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		await giveBack(viewOnly);
		const inView = viewOnly.w.imap.deliver(
			"[Gmail]/All Mail",
			mail(viewOnly.message.messageIdHeader),
		);
		await search(viewOnly);
		await assertFollowed(viewOnly, allMail, inView);

		const both = await seeds();
		await giveBack(both);
		both.w.imap.deliver("[Gmail]/All Mail", mail(both.message.messageIdHeader));
		const inFolder = both.w.imap.deliver(
			"Projects",
			mail(both.message.messageIdHeader),
		);
		await search(both);
		await assertFollowed(both, both.projects, inFolder);
	});

	// Where folders are labels, only the server's search knows a mail that sync has
	// passed, and that search can run behind.
	it("drops the row of a mail that is nowhere, and looks twice where folders are labels", async () => {
		const plain = await arrange();
		await giveBack(plain);
		await search(plain);
		assert.equal(await plain.w.row(plain.message.messageId), undefined);

		const a = await arrange();
		const allMail = await a.w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		a.w.imap.deliver("[Gmail]/All Mail", mail("<other@example.com>"));
		await a.w.sync(allMail.mailboxId);
		await giveBack(a);

		await search(a);
		await assertGivenBack(a);
		await assert.rejects(search(a), /asking once more/);
		await assertGivenBack(a);
		assert.equal(await a.w.undoneAt(), undefined);

		await search(a, 2);
		assert.equal(await a.w.row(a.message.messageId), undefined);
		assert.deepEqual(await a.w.threadRows(a.message.messageId), []);
		assert.ok(await a.w.undoneAt());
	});

	it("does nothing for a row that was not given back, or whose mail is still in its folder", async () => {
		const a = await arrange();
		await giveBack(a);
		const settled = await a.w.message(a.inbox);
		a.w.imap.log.length = 0;
		await search(a, 1, settled.messageId);
		assert.deepEqual(a.w.imap.log, []);

		const refused = await arrange();
		const event = await move(refused, refused.message);
		refused.w.imap.uidplus = false;
		refused.w.imap.ignoreNext.add("MOVE");
		await handleMessageMove(event, refused.w.ctx(), 1);
		await giveBack(refused, await refused.w.message(refused.inbox));
		await search(refused);
		refused.w.imap.log.length = 0;
		await search(refused, 2, refused.message.messageId);
		await assertGivenBack(refused, MessageMutation.move, REFUSED_SYNC_STATUS);
		assert.deepEqual(refused.w.imap.commands("LIST"), []);
	});

	describe("keeps the row", () => {
		const searchedTwice = async (a: Arranged): Promise<void> => {
			await search(a);
			await search(a, 2);
			await assertAnswered(a);
			assert.ok(await a.w.undoneAt());
		};

		it("when a folder cannot be opened, and still finds the mail behind it", async () => {
			const a = await arrange();
			await giveBack(a);
			const failArchive = () =>
				a.w.imap.justBefore.set("EXAMINE Archive", () => {
					a.w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
				});
			failArchive();
			await search(a);
			await assertAnswered(a);

			const movedTo = a.w.imap.deliver(
				"Projects",
				mail(a.message.messageIdHeader),
			);
			await giveBack(a);
			failArchive();
			await search(a);
			await assertFollowed(a, a.projects, movedTo);
		});

		it("when the server cannot be reached, and tells the app at the last attempt", async () => {
			const a = await arrange();
			await giveBack(a);

			a.w.imap.failNext.LIST = new Error("Connection reset");
			await assert.rejects(search(a, 2), /Connection reset/);
			assert.equal(await a.w.undoneAt(), undefined);
			a.w.imap.failNext.LIST = new Error("Connection reset");
			await assert.rejects(search(a, 3), /Connection reset/);

			await assertGivenBack(a);
			assert.ok(await a.w.undoneAt());
		});

		it("when the mail has no Message-ID, and one with its Date has other content", async () => {
			const a = await arrange((w, inbox) => w.unnamedMessage(inbox));
			await giveBack(a);
			a.w.imap.deliver("Projects", unnamedMail("another"));
			await searchedTwice(a);

			const movedTo = a.w.imap.deliver("Projects", unnamedMail(), {
				internalDate: new Date("2026-01-01"),
			});
			await giveBack(a);
			await search(a);
			await assertFollowed(a, a.projects, movedTo);
		});

		it("when a folder has a look-alike with other content", async () => {
			const a = await arrange();
			await giveBack(a);
			a.w.imap.deliver(
				"Projects",
				mail(a.message.messageIdHeader, "[LIST] test"),
			);
			await searchedTwice(a);
		});

		it("while it has labels and the copy with a row of its own is another mail", async () => {
			const a = await arrange();
			const { accountConfigId } = a.w.account;
			const { messageId, messageIdHeader } = a.message;
			const { labelId } = await a.w.client.label.create({
				accountConfigId,
				name: "Bills",
			});
			await a.w.client.messageLabel.apply({
				accountConfigId,
				messageId,
				labelId,
			});
			a.w.imap.deliver("Projects", mail(messageIdHeader, "[LIST] test"));
			await a.w.sync(a.projects.mailboxId);
			await giveBack(a);

			await search(a, 2);
			await assertAnswered(a);

			await a.w.client.messageLabel.remove(messageId, labelId);
			await giveBack(a);
			await search(a, 2);
			assert.equal(await a.w.row(messageId), undefined);
		});

		it("when the person moved the mail again during the search", async () => {
			const a = await arrange();
			await giveBack(a);
			beforeNext(a.w.client.message, "deleteIfPlacement", () =>
				move(a, a.message),
			);

			await search(a, 2);

			assert.equal(
				(await a.w.row(a.message.messageId))?.status,
				MessageStatus.moving,
			);
		});

		it("when the person opens the mail or stars it", async () => {
			const a = await arrange();
			await giveBack(a);
			const { messageId, uid } = a.message;
			await syncMessageBody(
				{
					type: "SYNC_MESSAGE_BODY",
					eventId: "body",
					timestamp: Date.now(),
					accountId: a.w.account.accountId,
					mailboxId: a.inbox.mailboxId,
					messageIds: [messageId],
					messages: [{ messageId, uid }],
				},
				a.w.ctx(),
				3,
			).catch(() => undefined);
			await assertGivenBack(a);
			assert.equal(pushes(a.w), 1);

			await a.w.client.flagQueue.updateFlags(
				a.w.account.accountConfigId,
				messageId,
				a.w.account.accountId,
				{ isStarred: true },
			);
			a.w.imap.failNext.STORE = new Error("Connection reset");
			await handleFlagPush(
				last<FlagPushEvent>(a.w, "FLAG_PUSH"),
				a.w.ctx(),
				3,
			).catch(() => undefined);
			await assertGivenBack(a);
			assert.equal(pushes(a.w), 1);
		});
	});

	it("finds a mail that moves into a folder that has already answered", async () => {
		const a = await arrange();
		await giveBack(a);
		let movedTo = 0;
		a.w.imap.justBefore.set("EXAMINE Projects", () => {
			movedTo = a.w.imap.deliver("INBOX", mail(a.message.messageIdHeader));
		});

		await search(a);

		await assertFollowed(a, a.inbox, movedTo);
	});

	it("tries again when the mail is in a folder that Remit does not know yet", async () => {
		const a = await arrange();
		await giveBack(a);
		a.w.imap.addFolder("New");
		a.w.imap.deliver("New", mail(a.message.messageIdHeader));

		await assert.rejects(search(a), /folder without a row/);

		await assertGivenBack(a);
		last(a.w, "SYNC_MAILBOXES");
	});

	it("tries again when the folder that has the mail is being synced", async () => {
		const a = await arrange();
		await giveBack(a);
		const movedTo = a.w.imap.deliver(
			"Projects",
			mail(a.message.messageIdHeader),
		);
		await a.w.client.mailboxLock.withMailboxLock(
			a.projects.mailboxId,
			"SYNC_MESSAGES",
			a.w.account.accountId,
			() => assert.rejects(search(a), /asking once more/),
		);
		await assertGivenBack(a);

		await search(a, 2);
		await assertFollowed(a, a.projects, movedTo);
	});

	it("gives two copies of one mail a place of their own", async () => {
		const a = await arrange();
		const header = a.message.messageIdHeader;
		const twin = await a.w.message(a.inbox, { messageIdHeader: header });
		assert.notEqual(twin.messageId, a.message.messageId);
		await giveBack(a);
		await giveBack(a, twin);
		const uids = [1, 2].map(() => a.w.imap.deliver("Projects", mail(header)));

		await search(a, 1, a.message.messageId);
		await search(a, 1, twin.messageId);

		const rows = [
			await a.w.row(a.message.messageId),
			await a.w.row(twin.messageId),
		];
		assert.deepEqual(rows.map((row) => row?.uid).sort(), uids);
	});

	it("lets another job have the only connection between two folders", async () => {
		const a = await arrange();
		await giveBack(a);
		const pool = createConnectionPool({ size: 1, overflow: "Wait" }, a.w.scope);
		const order: string[] = [];
		const note = (path: string) =>
			a.w.imap.justBefore.set(`EXAMINE ${path}`, () => {
				order.push(path);
			});
		let other: Promise<unknown> = Promise.resolve();
		a.w.imap.justBefore.set("EXAMINE Archive", () => {
			order.push("Archive");
			const borrowed = pool.borrow(a.w.account, {
				kind: "password",
				password: "app-password",
			} as never);
			other = borrowed
				.getConnection()
				.then(() => order.push("the other job"))
				.finally(() => borrowed.release());
		});
		note("Projects");

		await search(a, 2, undefined, a.w.ctx({ pool }));
		await other;

		assert.deepEqual(order, ["Archive", "the other job", "Projects"]);
	});
});

describe("a job that no longer finds its mail in the folder", () => {
	const bodyJob = ({ w, inbox, message }: Arranged): SyncMessageBodyEvent => ({
		type: "SYNC_MESSAGE_BODY",
		eventId: "body",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		mailboxId: inbox.mailboxId,
		messageIds: [message.messageId],
		messages: [{ messageId: message.messageId, uid: message.uid }],
	});

	/** Every delivery of the job, as the queue makes them. */
	const fetchText = async (a: Arranged, event = bodyJob(a)): Promise<void> => {
		const { attempts } = a.w.ctx().config;
		for (let count = 1; count < attempts.body; count += 1) {
			await syncMessageBody(event, a.w.ctx(), count).catch(() => undefined);
		}
		await syncMessageBody(event, a.w.ctx(), attempts.body);
	};

	const categorise = ({ w, message }: Arranged) =>
		w.client.message.update(message.messageId, {
			category: MessageCategory.newsletter,
		});

	const warningsShown = async ({ w }: Arranged): Promise<number> =>
		(
			await w.client.syncWarning.listSurfacedByAccountConfigId(
				w.account.accountConfigId,
				w.ctx().config.attempts.body,
				1,
			)
		).total;

	/** Another app files the mail in `Projects`. */
	const takenToProjects = async (a: Arranged): Promise<number> => {
		await a.w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		const uid = a.w.imap.deliver("Projects", mail(a.message.messageIdHeader));
		await a.w.sync(a.projects.mailboxId);
		a.w.imap.expunge("INBOX", a.message.uid);
		return uid;
	};

	it("follows a mail that another app took out of the folder, and gets its text there", async () => {
		const a = await arrange();
		await categorise(a);
		const uid = await takenToProjects(a);

		await fetchText(a);
		assert.equal((await a.w.row(a.message.messageId))?.uid, a.message.uid);
		assert.equal(await warningsShown(a), 1);
		await search(a);

		await assertFollowed(a, a.projects, uid);
		assert.equal(await warningsShown(a), 0);
		assert.equal(
			(await a.w.row(a.message.messageId))?.category,
			MessageCategory.newsletter,
		);
		await fetchText(a, last<SyncMessageBodyEvent>(a.w, "SYNC_MESSAGE_BODY"));
		assert.ok((await a.w.row(a.message.messageId))?.bodyStorageKey);

		// A replay of the dead letter comes long after.
		await fetchText(a);
		await assertFollowed(a, a.projects, uid);
		assert.equal(pushes(a.w), 1);
	});

	it("asks for one search for all mail that left, and none for a mail that is not to be found", async () => {
		const a = await arrange();
		const other = await a.w.message(a.inbox);
		const event = {
			...bodyJob(a),
			messageIds: [a.message.messageId, other.messageId],
			messages: [a.message, other],
		};
		a.w.imap.empty("INBOX");
		a.w.imap.justBefore.set("EXAMINE Archive", () => {
			a.w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
		});

		await fetchText(a, event);
		assert.equal(pushes(a.w), 1);
		await search(a);
		await fetchText(a, event);

		assert.equal(pushes(a.w), 1);
		for (const { messageId } of [a.message, other]) {
			assert.equal(
				(await a.w.row(messageId))?.syncStatus,
				MessageSyncStatus.abandoned,
			);
		}
	});

	/** The folder's sync that a push asked for looks twice, and then has the mail searched for. */
	const searchAfterSync = async (a: Arranged): Promise<void> => {
		for (const isSecondLook of [undefined, true]) {
			const event = last<SyncMessagesEvent>(a.w, "SYNC_MESSAGES");
			assert.equal(event.mailboxId, a.inbox.mailboxId);
			assert.equal(event.isSecondLook, isSecondLook);
			await syncMessages(event, a.w.ctx());
		}
		await search(a);
	};

	it("sends a star to the folder where the mail is now", async () => {
		const a = await arrange();
		await categorise(a);
		const { accountConfigId, accountId } = a.w.account;
		await a.w.client.flagQueue.updateFlags(
			accountConfigId,
			a.message.messageId,
			accountId,
			{ isStarred: true },
		);
		const push = last<FlagPushEvent>(a.w, "FLAG_PUSH");
		const uid = await takenToProjects(a);
		a.w.imap.failNext.STORE = new Error("Connection reset");

		await handleFlagPush(push, a.w.ctx(), a.w.ctx().config.attempts.flagPush);
		assert.equal((await a.w.row(a.message.messageId))?.uid, a.message.uid);
		await searchAfterSync(a);
		await assertFollowed(a, a.projects, uid);
		assert.equal(
			(await a.w.row(a.message.messageId))?.category,
			MessageCategory.newsletter,
		);

		await handleFlagPush(push, a.w.ctx(), 1);
		const server = a.w.imap.connection();
		await server.openBox("Projects");
		const [starred] = await server.fetchMessages([uid]);
		assert.ok(starred?.flags.includes("\\Flagged"));
	});

	const changes = [
		{ input: { isStarred: true }, before: [], wanted: ["\\Flagged"] },
		{ input: { isRead: true }, before: [], wanted: ["\\Seen"] },
		{ input: { isRead: false }, before: ["\\Seen"], wanted: [] },
	];

	/** The person changes a mail that another app has just taken out of the folder. */
	const changeAfter = async (
		a: Arranged,
		{ input, before }: (typeof changes)[number],
		taken: () => void,
	): Promise<void> => {
		const { accountConfigId, accountId } = a.w.account;
		a.w.imap.store("INBOX", [a.message.uid], before);
		await a.w.sync(a.inbox.mailboxId);
		taken();
		await a.w.client.flagQueue.updateFlags(
			accountConfigId,
			a.message.messageId,
			accountId,
			input,
		);
		await push(a);
	};

	const push = (a: Arranged): Promise<void> =>
		handleFlagPush(last<FlagPushEvent>(a.w, "FLAG_PUSH"), a.w.ctx(), 1);

	/** What the next sync round sends again, also for a mail that has no row any more. */
	const owed = async ({ w }: Arranged): Promise<number> =>
		(await w.client.flagPush.listUnqueuedByAccountId(w.account.accountId, 0))
			.length;

	const flagsInApp = async ({ w, message }: Arranged): Promise<string[]> => {
		const flags = await w.client.messageFlag.getFlags(message.messageId);
		const row = await w.client.threadMessage.findByMessageId(
			w.account.accountConfigId,
			message.messageId,
		);
		const names = flags.map(({ flagName }) => flagName);
		assert.equal(row?.isRead, names.includes("\\Seen"));
		assert.equal(row?.hasStars, names.includes("\\Flagged"));
		return names;
	};

	for (const change of changes) {
		const name = JSON.stringify(change.input);

		it(`sends a change that the server took without a word to the new folder: ${name}`, async () => {
			const a = await arrange();
			let uid = 0;
			await changeAfter(a, change, () => {
				uid = a.w.imap.deliver("Projects", mail(a.message.messageIdHeader), {
					flags: change.before,
				});
				a.w.imap.expunge("INBOX", a.message.uid);
			});
			assert.equal(await owed(a), 1);

			await searchAfterSync(a);
			await assertFollowed(a, a.projects, uid);
			assert.deepEqual(await flagsInApp(a), change.wanted);
			await push(a);

			assert.deepEqual(a.w.imap.flagsOf("Projects", uid), change.wanted);
			assert.deepEqual(await flagsInApp(a), change.wanted);
			assert.equal(await owed(a), 0);
		});

		it(`lets a mail go that no folder has any more, together with its change: ${name}`, async () => {
			const a = await arrange();
			await changeAfter(a, change, () =>
				a.w.imap.expunge("INBOX", a.message.uid),
			);

			await searchAfterSync(a);

			assert.equal(await a.w.row(a.message.messageId), undefined);
			assert.equal(await owed(a), 0);
		});
	}

	/**
	 * `work` runs all jobs that are queued from here on until the queue is empty, and
	 * each search once, after `beforeSearch`. `round` is a sync round with its jobs.
	 */
	const workerOf = (w: World, beforeSearch: () => void = () => {}) => {
		let done = w.queued().length;
		const work = async (): Promise<void> => {
			while (done < w.queued().length) {
				const jobs = w.queued().slice(done);
				done += jobs.length;
				const run = async <T>(type: string, job: (event: T) => unknown) => {
					for (const event of jobs) {
						if (event.type === type) await job(event as T);
					}
				};
				await run<FlagPushEvent>("FLAG_PUSH", (event) =>
					handleFlagPush(event, w.ctx(), 1),
				);
				await run<SyncMessagesEvent>("SYNC_MESSAGES", (event) =>
					syncMessages(event, w.ctx()),
				);
				await run<PlacementMovePushEvent>("PLACEMENT_MOVE_PUSH", (event) => {
					beforeSearch();
					return handlePlacementMovePush(event, w.ctx(), 1).catch(() => {});
				});
			}
		};
		const round = async (): Promise<void> => {
			const event: SyncMailboxesEvent = {
				type: "SYNC_MAILBOXES",
				explicitRequest: true,
				eventId: "round",
				timestamp: Date.now(),
				accountId: w.account.accountId,
			};
			await syncMailboxes(event, w.ctx());
			await work();
		};
		return { work, round };
	};

	/**
	 * Three stars on three mails that another app took out of INBOX, with their jobs.
	 */
	const threeStars = async (
		taken: (a: Arranged, moved: SeededMessage) => void,
		beforeSearch: (a: Arranged) => void = () => {},
	) => {
		const a = await arrange();
		const { w } = a;
		const mails = [
			a.message,
			await w.message(a.inbox),
			await w.message(a.inbox),
		];
		for (const moved of mails) {
			taken(a, moved);
			w.imap.expunge("INBOX", moved.uid);
		}
		const { work, round } = workerOf(w, () => beforeSearch(a));
		for (const { messageId } of mails) {
			await w.client.flagQueue.updateFlags(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
				{ isStarred: true },
			);
		}
		await work();
		return { a, round };
	};

	it("asks for one search for many changes, and sends each of them to the new folder", async () => {
		const { a, round } = await threeStars(({ w }, { messageIdHeader }) => {
			w.imap.deliver("Projects", mail(messageIdHeader));
		});
		assert.equal(pushes(a.w), 1);

		await round();

		assert.deepEqual(
			a.w.imap.messages("Projects").map(({ flags }) => flags),
			[["\\Flagged"], ["\\Flagged"], ["\\Flagged"]],
		);
		assert.equal(await owed(a), 0);
	});

	it("asks for at most one search in a sync round while each search fails", async () => {
		let broken = 0;
		const { a, round } = await threeStars(
			() => {},
			({ w }) => {
				w.imap.justBefore.set("EXAMINE Archive", () => {
					broken += 1;
					w.imap.failNext.EXAMINE = new Error("Connection reset");
				});
			},
		);

		for (let rounds = 0; rounds < 3; rounds += 1) await round();

		assert.equal(await owed(a), 3);
		assert.equal(broken, pushes(a.w));
		assert.ok(broken > 0 && broken <= 4, `${broken} searches`);
	});

	/** The person changes a mail that another app has just marked, after `copied`. */
	const changeMarked = async (
		a: Arranged,
		{ input, before }: (typeof changes)[number],
		copied: () => void = () => {},
	) => {
		const { w, inbox, message } = a;
		w.imap.store("INBOX", [message.uid], before);
		await w.sync(inbox.mailboxId);
		copied();
		w.imap.store("INBOX", [message.uid], [...before, "\\Deleted"]);
		const { work, round } = workerOf(w);
		await w.client.flagQueue.updateFlags(
			w.account.accountConfigId,
			message.messageId,
			w.account.accountId,
			input,
		);
		await work();
		return round;
	};

	for (const change of changes) {
		const name = JSON.stringify(change.input);

		it(`sends a change to the copy when another app copied the mail and marked the original: ${name}`, async () => {
			const a = await arrange();
			let uid = 0;
			const round = await changeMarked(a, change, () => {
				uid = a.w.imap.deliver("Projects", mail(a.message.messageIdHeader), {
					flags: change.before,
				});
			});

			for (let rounds = 0; rounds < 2; rounds += 1) await round();

			await assertFollowed(a, a.projects, uid);
			assert.deepEqual(a.w.imap.flagsOf("Projects", uid), change.wanted);
			assert.deepEqual(await flagsInApp(a), change.wanted);
			assert.equal(await owed(a), 0);
		});

		it(`lets a change rest on a mail that is only marked, and the folder with it: ${name}`, async () => {
			const a = await arrange();
			const round = await changeMarked(a, change);
			for (let rounds = 0; rounds < 2; rounds += 1) await round();
			assert.equal(await owed(a), 0);
			const { length } = a.w.queued();

			await round();

			assert.equal(a.w.queued().length, length);
			const row = await a.w.row(a.message.messageId);
			assert.equal(row?.mailboxId, a.inbox.mailboxId);
			assert.deepEqual(await flagsInApp(a), change.wanted);
			assert.deepEqual(
				a.w.imap.flagsOf("INBOX", a.message.uid),
				["\\Deleted", ...change.wanted].sort(),
			);
			assert.equal(await a.w.undoneAt(), undefined);
		});
	}

	it("ends the wait for a copy after one whole round, also when each round finds new mail", async () => {
		const a = await arrange();
		const round = await changeMarked(a, changes[0]);
		for (let rounds = 0; rounds < 2; rounds += 1) {
			assert.equal(await owed(a), 1);
			a.w.imap.deliver("Projects", mail(`<new-${rounds}@example.com>`));
			await round();
		}
		assert.equal(await owed(a), 0);
	});

	it("ends the wait for a copy also when the job runs before its own round has ended", async () => {
		const a = await arrange();
		const round = await changeMarked(a, changes[0]);
		await round();
		let left = await owed(a);
		assert.equal(left, 1);
		beforeNext(a.w.client.mailboxLock, "listByAccount", async () => {
			await push(a);
			left = await owed(a);
		});
		await round();
		assert.equal(left, 0);
	});

	it("keeps a change for the copy when it was made during a round, and its job comes twice", async () => {
		const a = await arrange();
		const { w, inbox, message } = a;
		await w.sync(inbox.mailboxId);
		const { round } = workerOf(w);
		await round();
		// The round has asked every folder for news by then.
		beforeNext(w.client.mailboxLock, "listByAccount", async () => {
			w.imap.deliver("Projects", mail(message.messageIdHeader));
			w.imap.store("INBOX", [message.uid], ["\\Deleted"]);
			await w.client.flagQueue.updateFlags(
				w.account.accountConfigId,
				message.messageId,
				w.account.accountId,
				{ isStarred: true },
			);
		});
		await round();
		await push(a);
		assert.equal(await owed(a), 1);

		for (let rounds = 0; rounds < 2; rounds += 1) await round();

		assert.deepEqual(
			w.imap.messages("Projects").map(({ flags }) => flags),
			[["\\Flagged"]],
		);
	});
});
