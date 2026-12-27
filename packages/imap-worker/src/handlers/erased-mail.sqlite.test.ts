/**
 * What a mail leaves behind when its row goes (#1879). A mail that is gone for
 * good leaves nothing. One that another program moved comes back under the same
 * id, with the labels and the answer it had.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import {
	CalendarSuggestionState,
	MailboxSpecialUse,
} from "@remit/domain-enums";
import type { IImapConnection } from "@remit/mailbox-service";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type {
	EmptyTrashEvent,
	MailboxDeleteEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
	SyncMessageBodyEvent,
} from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { handleEmptyTrash } from "./empty-trash.js";
import { processMailboxManagement } from "./mailbox-management.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMessageBody } from "./sync-message-body.js";

const { Accepted, Pending } = CalendarSuggestionState;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/** Two invitations in one mail: the person answers one of them. */
const INVITATION = eml(
	{
		"Message-ID": "<invitation@example.com>",
		From: "Friend <friend@example.com>",
		To: "Person <person@example.com>",
		Date: "Tue, 14 Nov 2023 22:13:20 +0000",
		Subject: "Two meetings",
		"Content-Type": 'multipart/mixed; boundary="part"',
	},
	[
		...["one", "two"].flatMap((uid) => [
			"--part",
			"Content-Type: text/calendar; method=REQUEST; charset=utf-8",
			"",
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Example//EN",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			`UID:${uid}@example.com`,
			"DTSTAMP:20231114T221320Z",
			"DTSTART:20231120T090000Z",
			"DTEND:20231120T100000Z",
			"SUMMARY:Meeting",
			"ORGANIZER:mailto:friend@example.com",
			"ATTENDEE:mailto:person@example.com",
			"END:VEVENT",
			"END:VCALENDAR",
		]),
		"--part--",
		"",
	].join("\r\n"),
);

const LABEL = "label";

const last = <T>(w: World, type: string): T => {
	const event = w.queued().findLast((body) => body.type === type);
	assert.ok(event, `a ${type} was enqueued`);
	return event as T;
};

/** Every row in this folder once it is synced, with the body of each mail read. */
const syncWithBodies = async (
	w: World,
	{ mailboxId }: MailboxItem,
): Promise<string[]> => {
	await w.sync(mailboxId);
	const rows = await w.client.message.listAllByMailbox(mailboxId);
	const event: SyncMessageBodyEvent = {
		type: "SYNC_MESSAGE_BODY",
		eventId: "body",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		mailboxId,
		messageIds: rows.map(({ messageId }) => messageId),
	};
	await syncMessageBody(event, w.ctx(), 1);
	return event.messageIds as string[];
};

const leftOf = async (w: World, messageId: string) => ({
	labels: (await w.client.messageLabel.listByMessageId(messageId)).map(
		({ labelId }) => labelId,
	),
	invitations: (
		await w.client.calendarSuggestion.listByMessage(
			w.account.accountConfigId,
			messageId,
		)
	)
		.map(({ state }) => state)
		.sort(),
});

const NOTHING = { labels: [], invitations: [] };
const EVERYTHING = { labels: [LABEL], invitations: [Accepted, Pending] };

/** A labelled mail in `path`, with one of its two invitations answered. */
const arrange = async (path: string) => {
	const w = await store.world();
	const folders = {
		INBOX: await w.folder("INBOX"),
		Trash: await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash }),
		Old: await w.folder("Old"),
		Archive: await w.folder("Archive"),
	};
	const folder = folders[path as keyof typeof folders];
	const uid = w.imap.deliver(path, INVITATION);
	const [messageId] = await syncWithBodies(w, folder);
	assert.ok(messageId);
	const { accountConfigId } = w.account;
	await w.client.messageLabel.apply({
		messageId,
		labelId: LABEL,
		accountConfigId,
	});
	const [answered] = await w.client.calendarSuggestion.listByMessage(
		accountConfigId,
		messageId,
	);
	assert.ok(answered);
	await w.client.calendarSuggestion.settle(
		accountConfigId,
		answered.suggestionId,
		{ state: Accepted, acceptedCalendarObjectId: "event" },
	);
	assert.deepEqual(await leftOf(w, messageId), EVERYTHING);
	return { w, folders, folder, uid, messageId };
};

type Arranged = Awaited<ReturnType<typeof arrange>>;

/** What another mail program does, unseen by Remit. */
const moveElsewhere = (
	{ w, uid }: Arranged,
	from: string,
	to: string,
): void => {
	w.imap.expunge(from, uid);
	w.imap.deliver(to, INVITATION);
};

const assertReturns = async (
	{ w, messageId }: Arranged,
	folder: MailboxItem,
): Promise<void> => {
	assert.equal(await w.row(messageId), undefined);
	assert.deepEqual(await leftOf(w, messageId), {
		labels: [LABEL],
		invitations: [Accepted],
	});
	assert.deepEqual(await syncWithBodies(w, folder), [messageId]);
	assert.deepEqual(await leftOf(w, messageId), EVERYTHING);
};

const contextOver = (w: World, connection: IImapConnection) =>
	w.ctx({
		pool: w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		})),
	});

const emptyTrash = async (
	{ w }: Arranged,
	beforeErase?: () => void,
): Promise<void> => {
	const { accountConfigId, accountId } = w.account;
	await w.client.messageMove.emptyTrash(accountConfigId, accountId);
	const connection: IImapConnection = w.imap.connection();
	if (beforeErase) {
		beforeNext(connection, "deleteMessages", async () => beforeErase());
	}
	await handleEmptyTrash(
		last<EmptyTrashEvent>(w, "EMPTY_TRASH"),
		contextOver(w, connection),
	);
};

const deletePermanently = async (a: Arranged): Promise<void> => {
	const { accountConfigId, accountId } = a.w.account;
	await a.w.client.messageMove.deleteMessage(
		accountConfigId,
		a.messageId,
		accountId,
		{ permanent: true },
	);
	await handleMessageDelete(
		last<MessageDeleteEvent>(a.w, "MESSAGE_DELETE"),
		a.w.ctx(),
		1,
	);
};

/** The newest search that was asked for. It goes over every folder. */
const search = (w: World, ctx = w.ctx(), receiveCount = 1): Promise<void> =>
	handlePlacementMovePush(
		last<PlacementMovePushEvent>(w, "PLACEMENT_MOVE_PUSH"),
		ctx,
		receiveCount,
	);

const deleteFolder = async (
	{ w, folder }: Arranged,
	moveMailTo: string | null = null,
	connection: IImapConnection = w.imap.connection(),
): Promise<void> => {
	await w.client.mailboxQueue.deleteMailbox(
		folder.mailboxId,
		w.account.accountId,
		{ requireEmpty: false, moveMailTo },
	);
	await processMailboxManagement(
		last<MailboxDeleteEvent>(w, "MAILBOX_DELETE"),
		contextOver(w, connection),
		1,
		async () => 3,
	);
	assert.equal(w.imap.hasFolder(folder.fullPath), false);
};

/** The account files by label: All Mail keeps what leaves any other folder. */
const fileByLabel = async ({ w, folders }: Arranged): Promise<MailboxItem> => {
	const allMail = await w.folder("[Gmail]/All Mail");
	await w.client.mailbox.update(w.account.accountId, folders.Trash.mailboxId, {
		specialUse: [MailboxSpecialUse.Trash],
	});
	return allMail;
};

describe("a mail that is gone for good leaves no invitation and no label", () => {
	it("when Trash is emptied", async () => {
		const a = await arrange("Trash");
		await emptyTrash(a);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await leftOf(a.w, a.messageId), NOTHING);
	});

	it("when the Trash of an account that files by label is emptied", async () => {
		const a = await arrange("Trash");
		await fileByLabel(a);
		await emptyTrash(a);
		assert.deepEqual(await leftOf(a.w, a.messageId), NOTHING);
	});

	it("when it is deleted permanently", async () => {
		const a = await arrange("INBOX");
		await deletePermanently(a);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await leftOf(a.w, a.messageId), NOTHING);
	});

	it("when its folder is deleted with its mail", async () => {
		const a = await arrange("Old");
		await deleteFolder(a);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await leftOf(a.w, a.messageId), NOTHING);
	});
});

/** Remit moves a mail that another program took, and searches every folder for it. */
const moveAndSearch = async ({
	w,
	folders,
	folder,
	uid,
	messageId,
}: Arranged): Promise<void> => {
	await w.client.messageMove.moveMessage(
		w.account.accountConfigId,
		messageId,
		folders.Old.mailboxId,
		w.account.accountId,
		folder.mailboxId,
	);
	if (w.imap.uids(folder.fullPath).includes(uid)) {
		w.imap.expunge(folder.fullPath, uid);
	}
	await handleMessageMove(
		last<MessageMoveEvent>(w, "MESSAGE_MOVE"),
		w.ctx(),
		1,
	);
	await search(w);
};

describe("a mail that a search finds nowhere", () => {
	it("comes back with its label and its answer when the server shows it again", async () => {
		const a = await arrange("INBOX");
		await moveAndSearch(a);
		a.w.imap.deliver("Archive", INVITATION);
		await assertReturns(a, a.folders.Archive);
	});

	it("comes back with its label and its answer after a permanent delete that erased nothing", async () => {
		const a = await arrange("INBOX");
		a.w.imap.expunge("INBOX", a.uid);
		await deletePermanently(a);
		await search(a.w);
		a.w.imap.deliver("Archive", INVITATION);
		await assertReturns(a, a.folders.Archive);
	});

	it("keeps its label and its answer after a permanent delete that erased nothing, when another row lists a copy", async () => {
		const a = await arrange("INBOX");
		a.w.imap.deliver("Archive", INVITATION);
		await syncWithBodies(a.w, a.folders.Archive);
		a.w.imap.expunge("INBOX", a.uid);
		await deletePermanently(a);
		await search(a.w);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await leftOf(a.w, a.messageId), {
			labels: [LABEL],
			invitations: [Accepted],
		});
	});

	it("keeps its row, label and answer when another row lists a copy, and its answer once the label is off", async () => {
		const a = await arrange("INBOX");
		a.w.imap.deliver("Archive", INVITATION);
		const [copy] = await syncWithBodies(a.w, a.folders.Archive);
		assert.notEqual(copy, a.messageId);
		await moveAndSearch(a);
		assert.ok(await a.w.row(a.messageId));
		assert.deepEqual(await leftOf(a.w, a.messageId), EVERYTHING);

		await a.w.client.messageLabel.remove(a.messageId, LABEL);
		await moveAndSearch(a);
		assert.equal(await a.w.row(a.messageId), undefined);
		assert.deepEqual(await leftOf(a.w, a.messageId), {
			labels: [],
			invitations: [Accepted],
		});
	});
});

describe("a mail that comes back keeps its label and its answer", () => {
	it("when another program moved it and its old folder is numbered again", async () => {
		const a = await arrange("INBOX");
		moveElsewhere(a, "INBOX", "Archive");
		a.w.imap.renumber("INBOX", 2);
		await a.w.sync(a.folder.mailboxId);
		await a.w.sync(a.folder.mailboxId);
		await assertReturns(a, a.folders.Archive);
	});

	it("when another program takes it out of Trash while Trash is emptied", async () => {
		const a = await arrange("Trash");
		await emptyTrash(a, () => moveElsewhere(a, "Trash", "Archive"));
		await assertReturns(a, a.folders.Archive);
	});

	it("when its row has no UID, it is deleted to Trash, and the server's search runs behind", async () => {
		const a = await arrange("INBOX");
		const { w, folder, uid, messageId } = a;
		const { accountConfigId, accountId } = w.account;
		await w.client.message.renumberUids(folder.mailboxId, [
			{ messageId, uid, newUid: 0 },
		]);
		moveElsewhere(a, "INBOX", "Archive");
		const connection: IImapConnection = w.imap.connection();
		connection.search = async () => [];
		await w.client.messageMove.deleteMessage(
			accountConfigId,
			messageId,
			accountId,
		);
		const behind = contextOver(w, connection);
		await handleMessageDelete(
			last<MessageDeleteEvent>(w, "MESSAGE_DELETE"),
			behind,
			1,
		);
		await search(w, behind);
		await assert.rejects(search(w, behind), /once more/);
		await search(w, behind, 2);
		await assertReturns(a, a.folders.Archive);
	});

	it("when its folder is deleted after its mail went to another folder", async () => {
		const a = await arrange("Old");
		await deleteFolder(a, "Archive");
		await assertReturns(a, a.folders.Archive);
	});

	it("when another program moved it out of a folder that is then deleted", async () => {
		const a = await arrange("Old");
		a.w.imap.deliver("Old", INVITATION);
		moveElsewhere(a, "Old", "Archive");
		await deleteFolder(a);
		await assertReturns(a, a.folders.Archive);
	});

	for (const [what, path, remove] of [
		["Trash is emptied", "Trash", emptyTrash],
		["the original is deleted permanently", "INBOX", deletePermanently],
		["its old folder is deleted", "Old", deleteFolder],
	] as const) {
		it(`when another program copied it and marked the original, and ${what}`, async () => {
			const a = await arrange(path);
			a.w.imap.deliver("Archive", INVITATION);
			a.w.imap.store(path, [a.uid], ["\\Deleted"]);
			await remove(a);
			await assertReturns(a, a.folders.Archive);
		});
	}

	for (const [what, path, remove] of [
		["Trash is emptied", "Trash", emptyTrash],
		["its folder is deleted", "Old", deleteFolder],
	] as const) {
		it(`when ${what} and the server didn't show it there`, async () => {
			const a = await arrange(path);
			const { w, folder, messageId, uid } = a;
			const newUid = w.imap.deliver(path, mail("<other@example.com>"));
			await w.client.message.renumberUids(folder.mailboxId, [
				{ messageId, uid, newUid },
			]);
			moveElsewhere(a, path, "Archive");
			await remove(a);
			await assertReturns(a, a.folders.Archive);
		});
	}

	it("when mail comes and goes in the folder while it is deleted", async () => {
		const a = await arrange("Old");
		const connection: IImapConnection = a.w.imap.connection();
		beforeNext(connection, "closeBox", async () => {
			moveElsewhere(a, "Old", "Archive");
		});
		await deleteFolder(a, null, connection);
		await assertReturns(a, a.folders.Archive);
	});

	it("when it is deleted permanently from a label and the server lists no view", async () => {
		const a = await arrange("INBOX");
		await a.w.folder("[Gmail]/Trash");
		await deletePermanently(a);
		a.w.imap.deliver("Archive", INVITATION);
		await assertReturns(a, a.folders.Archive);
	});

	for (const [what, path, remove] of [
		["it is deleted permanently from a label", "INBOX", deletePermanently],
		["its label is deleted", "Old", (a: Arranged) => deleteFolder(a)],
	] as const) {
		it(`when ${what} and All Mail still has it`, async () => {
			const a = await arrange(path);
			const allMail = await fileByLabel(a);
			a.w.imap.deliver(allMail.fullPath, INVITATION);
			await remove(a);
			await assertReturns(a, allMail);
		});
	}
});
