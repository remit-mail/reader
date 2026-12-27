/**
 * Mail that another program took off the server, which no list of changes says.
 * A sync round of its folder notices, and a job of its own asks every folder
 * before a row goes (#1819, #1761).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	CalendarInviteMethod,
	CalendarSuggestionSource,
	CalendarSuggestionState,
	MailboxCursorState,
	MailboxSpecialUse,
	MailboxSyncStatus,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
	ZoneCertainty,
} from "@remit/domain-enums";
import { sqliteDatabasePathsFromEnv } from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import { applyMigration } from "@remit/drizzle-service/test-sqlite";
import { type IImapConnection, MIN_CUT_OFF } from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { ProcessContext } from "../context.js";
import { emitFrom, SYNC_MESSAGES_PENDING } from "../emit.js";
import type {
	MessageDeleteEvent,
	PlacementMovePushEvent,
	SyncMessagesEvent,
} from "../events.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { showCopyNotMade } from "./copy-not-made.js";
import { requestSearch } from "./departed-message.js";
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
	inbox: MailboxItem;
	archive: MailboxItem;
	/** Runs what is on the queue, and what that sends, until nothing is left. */
	drain: (ctx?: ProcessContext) => Promise<string[]>;
}

const arrange = async (): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const archive = await w.folder("Archive");
	await w.sync(archive.mailboxId);
	let at = 0;
	const drain = async (ctx = w.ctx()): Promise<string[]> => {
		const ran: string[] = [];
		for (; at < w.queued().length; at += 1) {
			const event = w.queued()[at];
			if (event.type === "SYNC_MESSAGES") {
				await syncMessages(event as never as SyncMessagesEvent, ctx);
			} else if (event.type === "MESSAGE_DELETE") {
				await handleMessageDelete(event as never as MessageDeleteEvent, ctx, 1);
			} else if (event.type === "PLACEMENT_MOVE_PUSH") {
				await handlePlacementMovePush(
					event as never as PlacementMovePushEvent,
					ctx,
					1,
				);
			} else continue;
			ran.push(event.type as string);
		}
		return ran;
	};
	return { w, inbox, archive, drain };
};

const label = async (w: World, { messageId }: SeededMessage): Promise<void> => {
	const { accountConfigId } = w.account;
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Bills",
	});
	await w.client.messageLabel.apply({ accountConfigId, messageId, labelId });
};

const labels = async (w: World, { messageId }: { messageId: string }) =>
	(await w.client.messageLabel.listByMessageId(messageId)).length;

/** The mail has an invitation that the person answered. */
const answerInvitation = async (
	w: World,
	{ messageId }: SeededMessage,
): Promise<void> => {
	const { accountConfigId } = w.account;
	const { suggestionId } = await w.client.calendarSuggestion.put({
		accountConfigId,
		messageId,
		bodyPartId: "1",
		source: CalendarSuggestionSource.IcalendarPart,
		icalUid: "meeting@example.com",
		sequence: 0,
		method: CalendarInviteMethod.Request,
		summary: "Meeting",
		dtStart: "20260110T090000Z",
		dtEnd: "20260110T100000Z",
		endsAtUtc: "20260110T100000Z",
		allDay: false,
		location: "",
		organizer: "",
		zoneCertainty: ZoneCertainty.Explicit,
		icalData: "BEGIN:VCALENDAR",
	});
	await w.client.calendarSuggestion.settle(accountConfigId, suggestionId, {
		state: CalendarSuggestionState.Dismissed,
		acceptedCalendarObjectId: "",
	});
};

/** Another copy of the mail arrives in this folder, and sync lists it. */
const copyIn = async (
	w: World,
	{ fullPath, mailboxId }: MailboxItem,
	{ messageIdHeader }: SeededMessage,
	subject?: string,
): Promise<MessageItem> => {
	// So that no two rows were made in the same millisecond.
	await setTimeout(2);
	const uid = w.imap.deliver(fullPath, mail(messageIdHeader, subject));
	await w.sync(mailboxId);
	const copy = (await w.client.message.listAllByMailbox(mailboxId)).find(
		(row) => row.uid === uid,
	);
	assert.ok(copy);
	return copy;
};

const placeOf = async (w: World, { messageId }: SeededMessage) => {
	const row = await w.row(messageId);
	return row && [row.mailboxId, row.uid];
};

/** A server whose search by header runs behind all its mail. */
const behind = (w: World): ProcessContext["pool"] =>
	w.connectVia(() => {
		const server = w.imap.connection();
		const connection: IImapConnection = {
			...server,
			search: async (criteria) =>
				JSON.stringify(criteria).includes("HEADER")
					? []
					: server.search(criteria),
			fetchMessageBodies: (uids) => server.fetchMessageBodies(uids),
		};
		return {
			getConnection: async () => connection,
			disconnect: async () => {},
		};
	});

/** Fills a folder that was read, so that its mail is searched for. One that fits in a single fetch is read. */
const crowd = async (w: World, { fullPath, mailboxId }: MailboxItem) => {
	for (let mails = 0; mails < 600; mails += 1) {
		w.imap.deliver(fullPath, mail(`<${mails}@example.com>`));
	}
	const { uidNext } = w.imap.folder(fullPath);
	const isRead = async () =>
		(await w.client.mailbox.get(w.account.accountId, mailboxId)).uidNext ===
		uidNext;
	while (!(await isRead())) await w.sync(mailboxId);
};

/** The round that asks for the search. */
const secondRound = (w: World, { mailboxId }: MailboxItem, ctx = w.ctx()) =>
	syncMessages(
		{
			type: "SYNC_MESSAGES",
			eventId: "second round",
			timestamp: Date.now(),
			accountId: w.account.accountId,
			mailboxId,
			isSecondLook: true,
		},
		ctx,
	);

/** Runs the search that was asked for last, or the last one about this mail. */
const push = (
	w: World,
	receiveCount: number,
	ctx = w.ctx(),
	about?: SeededMessage,
) =>
	handlePlacementMovePush(
		w
			.queued()
			.findLast(
				({ type, messageId }) =>
					type === "PLACEMENT_MOVE_PUSH" &&
					(!about || about.messageId === messageId),
			) as never as PlacementMovePushEvent,
		ctx,
		receiveCount,
	);

/** The most mails that one answer of the store held in full, while `ctx` was used. */
const largestRead = (
	w: World,
): { ctx: ProcessContext; mails: () => number } => {
	let largest = 0;
	const message = new Proxy(w.client.message, {
		get: (target, key) => {
			const read = Reflect.get(target, key);
			if (typeof read !== "function") return read;
			return async (...args: unknown[]) => {
				const answer = await read.apply(target, args);
				if (Array.isArray(answer)) {
					const inFull = answer.filter(
						(row) => row?.internalDate !== undefined,
					);
					largest = Math.max(largest, inFull.length);
				}
				return answer;
			};
		},
	});
	return {
		ctx: w.ctx({ client: { ...w.client, message } }),
		mails: () => largest,
	};
};

describe("a mail that left its folder without Remit", () => {
	it("goes from Remit when no folder has it, and the other mail stays", async () => {
		const { w, inbox, drain } = await arrange();
		const erased = await w.message(inbox);
		const kept = await w.message(inbox);
		w.imap.expunge("INBOX", erased.uid);

		await w.sync(inbox.mailboxId);
		assert.ok(await w.row(erased.messageId), "one folder never removes a row");
		assert.deepEqual(await drain(), ["SYNC_MESSAGES", "PLACEMENT_MOVE_PUSH"]);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.deepEqual(await w.threadRows(erased.messageId), []);
		assert.ok(await w.row(kept.messageId));
		assert.ok(await w.undoneAt());
		for (const verb of ["MOVE", "STORE", "EXPUNGE"] as const) {
			assert.deepEqual(w.imap.commands(verb), []);
		}
	});

	it("is noticed without CONDSTORE as well", async () => {
		const { w, inbox, drain } = await arrange();
		w.imap.condstore = false;
		const erased = await w.message(inbox);
		w.imap.empty("INBOX");

		await w.sync(inbox.mailboxId);
		await drain();

		assert.equal(await w.row(erased.messageId), undefined);
	});

	it("is followed by the sync of its new folder, without a search", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const moved = await w.message(inbox);
		await label(w, moved);
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Archive", mail(moved.messageIdHeader));

		await w.sync(inbox.mailboxId);
		await w.sync(archive.mailboxId);

		assert.deepEqual(await drain(), ["SYNC_MESSAGES"]);
		assert.deepEqual(await placeOf(w, moved), [archive.mailboxId, uid]);
		assert.equal(await labels(w, moved), 1);
	});

	it("is found by reading what sync has not read, when the server's search runs behind", async () => {
		const { w, inbox, archive, drain } = await arrange();
		await w.message(archive);
		await w.sync(archive.mailboxId);
		const moved = await w.message(inbox);
		await label(w, moved);
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Archive", mail(moved.messageIdHeader));

		await w.sync(inbox.mailboxId);
		await drain(w.ctx({ pool: behind(w) }));

		assert.deepEqual(await placeOf(w, moved), [archive.mailboxId, uid]);
		assert.equal(await labels(w, moved), 1);
	});

	it("is found the same way in a folder that sync never read", async () => {
		const { w, inbox, drain } = await arrange();
		const projects = await w.folder("Projects");
		w.imap.deliver("Projects", mail("<other@example.com>"));
		const moved = await w.message(inbox);
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Projects", mail(moved.messageIdHeader));

		await w.sync(inbox.mailboxId);
		await drain(w.ctx({ pool: behind(w) }));

		assert.deepEqual(await placeOf(w, moved), [projects.mailboxId, uid]);
	});

	it("keeps its row when a folder can't be asked, and isn't searched for in each later round", async () => {
		const { w, inbox, drain } = await arrange();
		const erased = await w.message(inbox);
		await label(w, erased);
		w.imap.expunge("INBOX", erased.uid);
		await w.sync(inbox.mailboxId);
		w.imap.justBefore.set("EXAMINE Archive", () => {
			w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
		});
		await drain();

		const row = await w.row(erased.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, "none");
		assert.equal(await labels(w, erased), 1);

		await w.message(inbox);
		assert.deepEqual(await drain(), []);
	});

	it("keeps its row when it only fell below what a large folder shows", async () => {
		const { w, inbox, drain } = await arrange();
		const oldest = await w.message(inbox);
		await label(w, oldest);
		for (let mails = 0; mails < MIN_CUT_OFF; mails += 1) {
			w.imap.deliver("INBOX", mail(`<${mails}@example.com>`));
		}
		w.imap.expunge("INBOX", oldest.uid);
		await w.sync(inbox.mailboxId);
		await drain();

		assert.deepEqual(await placeOf(w, oldest), [inbox.mailboxId, oldest.uid]);
	});

	it("keeps its row when the update rebuilds a large folder that shows only its newest", async () => {
		const { w, inbox, drain } = await arrange();
		const { mailboxId } = inbox;
		const older = [await w.message(inbox), await w.message(inbox)];
		for (let mails = 0; mails < MIN_CUT_OFF; mails += 1) {
			w.imap.deliver("INBOX", mail(`<${mails}@example.com>`));
		}
		for (let round = 0; round < 3; round += 1) await w.sync(mailboxId);
		const [first, second] = older;
		await w.client.message.renumberUids(mailboxId, [
			{ messageId: first.messageId, uid: first.uid, newUid: second.uid },
		]);
		for (const { uid } of older) w.imap.expunge("INBOX", uid);
		const database = openSqlite({
			filename: sqliteDatabasePathsFromEnv().mail,
			mode: "open",
		});
		applyMigration(
			database,
			"mail",
			"20261226201710_rebuild_cursor_of_folders_with_shared_uid",
		);
		database.close();

		await w.sync(mailboxId);
		await drain();

		assert.equal(
			(await w.client.message.listAllByMailbox(mailboxId)).length,
			MIN_CUT_OFF + older.length,
		);
		for (const row of older) {
			assert.deepEqual(await placeOf(w, row), [mailboxId, 0]);
		}
	});

	it("keeps its row in a rebuild, until every folder was asked", async () => {
		const { w, inbox, drain } = await arrange();
		const erased = await w.message(inbox);
		w.imap.expunge("INBOX", erased.uid);
		await w.client.mailbox.update(w.account.accountId, inbox.mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});

		await w.sync(inbox.mailboxId);
		assert.deepEqual(await placeOf(w, erased), [inbox.mailboxId, 0]);
		await drain();

		assert.equal(await w.row(erased.messageId), undefined);
	});

	it("keeps its category when another app moved it and the server then renumbered its folder", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const moved = await w.message(inbox);
		await w.message(inbox);
		await label(w, moved);
		await w.client.message.update(moved.messageId, {
			category: MessageCategory.newsletter,
		});
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Archive", mail(moved.messageIdHeader));
		w.imap.renumber("INBOX", 2);

		// One round notices the new UIDVALIDITY, and the next rebuilds the folder.
		await w.sync(inbox.mailboxId);
		await w.sync(inbox.mailboxId);
		assert.deepEqual(await placeOf(w, moved), [inbox.mailboxId, 0]);
		await drain();
		await w.sync(archive.mailboxId);

		assert.deepEqual(await placeOf(w, moved), [archive.mailboxId, uid]);
		assert.equal(
			(await w.row(moved.messageId))?.category,
			MessageCategory.newsletter,
		);
		assert.equal(await labels(w, moved), 1);
	});

	it("keeps its row when the account files by label and doesn't list All Mail", async () => {
		const { w, inbox, drain } = await arrange();
		await w.folder("[Gmail]/Sent Mail");
		const archived = await w.message(inbox);
		w.imap.expunge("INBOX", archived.uid);

		await w.sync(inbox.mailboxId);
		await drain();

		assert.ok(await w.row(archived.messageId));
	});

	// Nobody moved or deleted that mail, so it isn't theirs to clear.
	it("keeps its row in such an account also when a copy of it was not made", async () => {
		const { w, inbox, drain } = await arrange();
		await w.folder("[Gmail]/Sent Mail");
		const other = await w.message(inbox);
		const archived = await w.message(inbox);
		await w.client.message.transitionPlacement(
			archived.messageId,
			{},
			{ syncStatus: MessageSyncStatus.failed },
		);
		await showCopyNotMade(w.client.message, archived.messageId);
		w.imap.expunge("INBOX", other.uid);
		w.imap.expunge("INBOX", archived.uid);

		await w.sync(inbox.mailboxId);
		await drain();

		assert.equal(
			(await w.row(archived.messageId))?.abandonedMutation,
			MessageMutation.copy,
		);
	});

	it("is judged by its own date, when All Mail doesn't reach back to an older one", async () => {
		const { w, inbox } = await arrange();
		const allMail = await w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		await crowd(w, allMail);
		const erasedFrom = (day: string) =>
			w.message(inbox, { internalDate: new Date(day) });
		const old = await erasedFrom("2010-01-01");
		const older = await erasedFrom("2005-01-01");
		const recent = await erasedFrom("2024-01-01");
		const newest = await erasedFrom("2025-01-01");
		w.imap.empty("INBOX");
		await secondRound(w, inbox);

		await push(w, 1);
		await push(w, 2);

		assert.ok(await w.row(older.messageId));
		assert.ok(await w.row(old.messageId));
		assert.equal(await w.row(recent.messageId), undefined);
		assert.equal(await w.row(newest.messageId), undefined);
	});

	it("is held against the mails that All Mail has had longest, alone and next to an older one", async () => {
		const { w, inbox } = await arrange();
		const allMail = await w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		await crowd(w, allMail);
		w.imap.deliver(allMail.fullPath, mail("<late@example.com>"), {
			internalDate: new Date("2008-01-01"),
		});
		await w.sync(allMail.mailboxId);
		const eraseAll = async (...days: string[]) => {
			const erased: SeededMessage[] = [];
			for (const day of days) {
				erased.push(await w.message(inbox, { internalDate: new Date(day) }));
			}
			w.imap.empty("INBOX");
			await secondRound(w, inbox);
			await push(w, 1);
			await push(w, 2);
			return erased;
		};

		const alone = await eraseAll("2010-01-01");
		const together = await eraseAll("2005-01-01", "2012-01-01");

		for (const { messageId } of [...alone, ...together]) {
			const row = await w.row(messageId);
			assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		}
	});

	it("is held against the first 50 mails of All Mail by whole days, with a day to spare", async () => {
		const { w, inbox } = await arrange();
		const allMail = await w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		await crowd(w, allMail);
		const erased = await w.message(inbox, {
			internalDate: new Date("2024-03-10T15:30:00Z"),
		});
		w.imap.expunge("INBOX", erased.uid);
		await secondRound(w, inbox);
		await push(w, 1);

		assert.deepEqual(
			w.imap.commands("SEARCH").filter((line) => line.includes("BEFORE")),
			[
				`SEARCH ${allMail.fullPath} [["SEQ","1:50"],["BEFORE","2024-03-09T00:00:00.000Z"]]`,
			],
		);
	});

	it("is found in a folder that the server leaves out of its list", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const moved = await w.message(inbox);
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Archive", mail(moved.messageIdHeader));
		w.imap.hiddenFromList.add("Archive");

		await w.sync(inbox.mailboxId);
		await drain();

		assert.deepEqual(await placeOf(w, moved), [archive.mailboxId, uid]);
	});

	it("is searched for again when the folders changed during the search", async () => {
		const { w, inbox, drain } = await arrange();
		const erased = await w.message(inbox);
		w.imap.expunge("INBOX", erased.uid);
		await w.sync(inbox.mailboxId);
		w.imap.justBefore.set("EXAMINE Archive", () => w.imap.addFolder("New"));

		await assert.rejects(drain(), /asking once more/);
		assert.notEqual(
			(await w.row(erased.messageId))?.syncStatus,
			MessageSyncStatus.abandoned,
		);

		await drain();
		assert.equal(await w.row(erased.messageId), undefined);
	});

	it("keeps its row with an answered invitation when a copy has a row, until the user deletes it", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const { accountConfigId } = w.account;
		const original = await w.message(inbox);
		await answerInvitation(w, original);
		w.imap.deliver("Archive", mail(original.messageIdHeader));
		await w.sync(archive.mailboxId);
		w.imap.expunge("INBOX", original.uid);

		await w.sync(inbox.mailboxId);
		await drain();
		assert.ok(await w.row(original.messageId));

		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		await w.client.messageMove.deleteMessage(
			accountConfigId,
			original.messageId,
			w.account.accountId,
		);
		await drain();
		assert.equal(await w.row(original.messageId), undefined);
	});

	it("is searched for also when the mail that the event is about waits for a filing", async () => {
		const { w, inbox, archive } = await arrange();
		const { accountId, accountConfigId } = w.account;
		const filed = await w.message(inbox);
		const erased = await w.message(inbox);
		w.imap.empty("INBOX");
		await w.client.placementMove.put({
			messageId: filed.messageId,
			accountId,
			accountConfigId,
			sourceMailboxId: inbox.mailboxId,
			destinationMailboxId: archive.mailboxId,
		});

		await w.client.message.transitionPlacement(
			filed.messageId,
			{ status: MessageStatus.active },
			{
				status: MessageStatus.moving,
				mailboxId: archive.mailboxId,
				originalMailboxId: inbox.mailboxId,
				originalUid: filed.uid,
			},
		);
		await handlePlacementMovePush(
			{
				type: "PLACEMENT_MOVE_PUSH",
				eventId: "departed",
				timestamp: Date.now(),
				accountId,
				accountConfigId,
				messageId: filed.messageId,
				departedFrom: inbox.mailboxId,
			},
			w.ctx(),
			1,
		);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.equal((await w.row(filed.messageId))?.status, MessageStatus.moving);
	});

	it("is marked when its row says nothing about the mail, so no later round asks", async () => {
		const { w, inbox, drain } = await arrange();
		const { messageId, threadMessageId, uid } = await w.message(inbox);
		await w.client.threadMessage.delete(
			w.account.accountConfigId,
			threadMessageId,
		);
		const [row] = await w.client.message.get([messageId]);
		await w.client.envelope.deleteEnvelope(row.envelopeId);
		w.imap.expunge("INBOX", uid);

		await w.sync(inbox.mailboxId);
		await drain();

		assert.equal(
			(await w.row(messageId))?.syncStatus,
			MessageSyncStatus.abandoned,
		);
	});

	// Where folders are labels, sync passes a second label without a row, and then
	// only the server's search knows that mail.
	it("keeps its row when it left between the two looks at another mail", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		const projects = await w.folder("Projects");
		const erased = await w.message(inbox);
		const labelled = await w.message(inbox);
		w.imap.deliver("Projects", mail(labelled.messageIdHeader));
		await crowd(w, projects);
		w.imap.expunge("INBOX", erased.uid);
		const ctx = w.ctx({ pool: behind(w) });
		await secondRound(w, inbox, ctx);

		await push(w, 1, ctx);
		assert.ok(await w.row(erased.messageId));
		w.imap.expunge("INBOX", labelled.uid);
		await push(w, 2, ctx);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.ok(await w.row(labelled.messageId));
	});

	it("keeps its row when it lost its UID between the two looks at another mail", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		const projects = await w.folder("Projects");
		const erased = await w.message(inbox);
		const labelled = await w.message(inbox);
		w.imap.deliver("Projects", mail(labelled.messageIdHeader));
		await crowd(w, projects);
		const rebuildWithout = async ({ uid }: SeededMessage) => {
			w.imap.expunge("INBOX", uid);
			await w.client.mailbox.update(w.account.accountId, inbox.mailboxId, {
				cursorState: MailboxCursorState.cursor_invalid,
			});
			await w.sync(inbox.mailboxId);
		};
		const ctx = w.ctx({ pool: behind(w) });
		await rebuildWithout(erased);
		await secondRound(w, inbox, ctx);

		await push(w, 1, ctx);
		assert.ok(await w.row(erased.messageId));
		await rebuildWithout(labelled);
		await push(w, 2, ctx);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.deepEqual(await placeOf(w, labelled), [inbox.mailboxId, 0]);
	});

	it("goes at the second look, which asks for the mail that its search left for later", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		const projects = await w.folder("Projects");
		const erased = await w.message(inbox);
		await crowd(w, projects);
		w.imap.expunge("INBOX", erased.uid);
		const ctx = w.ctx({ pool: behind(w) });
		await secondRound(w, inbox, ctx);
		await push(w, 1, ctx);
		const secondLook = w.queued().at(-1) as never as PlacementMovePushEvent;
		assert.equal(secondLook.isMoreLeft, false);
		const sent = w.queued().length;

		await handlePlacementMovePush({ ...secondLook, isMoreLeft: true }, ctx, 2);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.deepEqual(
			w
				.queued()
				.slice(sent)
				.map(({ type, mailboxId }) => [type, mailboxId]),
			[["SYNC_MESSAGES", inbox.mailboxId]],
		);
	});

	it("keeps its row when it came back and left again between the two looks", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		const projects = await w.folder("Projects");
		const labelled = await w.message(inbox);
		w.imap.deliver("Projects", mail(labelled.messageIdHeader));
		await w.sync(projects.mailboxId);
		const ctx = w.ctx({ pool: behind(w) });
		w.imap.expunge("INBOX", labelled.uid);
		await secondRound(w, inbox, ctx);
		await push(w, 1, ctx);

		const uid = w.imap.deliver("INBOX", mail(labelled.messageIdHeader));
		await w.sync(inbox.mailboxId);
		assert.deepEqual(await placeOf(w, labelled), [inbox.mailboxId, uid]);
		w.imap.expunge("INBOX", uid);
		await push(w, 2, ctx);

		assert.ok(await w.row(labelled.messageId));
	});

	it("keeps its row without a UID when the first look found it", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		const projects = await w.folder("Projects");
		const erased = await w.message(inbox);
		const { messageId, messageIdHeader } = await w.message(inbox);
		w.imap.deliver("Projects", mail(messageIdHeader));
		await crowd(w, projects);
		w.imap.empty("INBOX");
		await w.client.message.transitionPlacement(
			messageId,
			{ status: MessageStatus.active },
			{ syncStatus: MessageSyncStatus.failed, uid: 0 },
		);
		await requestSearch(emitFrom(w.ctx()), w.account, messageId);

		await push(w, 1);
		await push(w, 2, w.ctx({ pool: behind(w) }));

		assert.equal(await w.row(erased.messageId), undefined);
		assert.ok(await w.row(messageId));
	});

	it("is told to the app after its second look, also when other mail has its answer first", async () => {
		const { w, inbox } = await arrange();
		await w.folder("[Gmail]/All Mail", { specialUse: MailboxSpecialUse.All });
		await crowd(w, await w.folder("Projects"));
		const deleted = await w.message(inbox);
		const moved = await w.message(inbox);
		w.imap.empty("INBOX");
		w.imap.deliver("Projects", mail(moved.messageIdHeader));
		await w.client.message.transitionPlacement(
			deleted.messageId,
			{ status: MessageStatus.active },
			{
				syncStatus: MessageSyncStatus.failed,
				abandonedMutation: MessageMutation.delete,
			},
		);
		await requestSearch(emitFrom(w.ctx()), w.account, deleted.messageId);

		await push(w, 1);
		assert.notEqual((await w.row(moved.messageId))?.mailboxId, inbox.mailboxId);
		assert.ok(await w.row(deleted.messageId));
		assert.equal(await w.undoneAt(), undefined);

		await push(w, 2);
		assert.equal(await w.row(deleted.messageId), undefined);
		assert.ok(await w.undoneAt());
	});

	it("is searched for by its own job when the search for another mail leaves it out, also when its category is written", async () => {
		const { w, inbox, drain } = await arrange();
		const deleted = [await w.message(inbox), await w.message(inbox)];
		for (let mails = 0; mails < MIN_CUT_OFF; mails += 1) {
			w.imap.deliver("INBOX", mail(`<${mails}@example.com>`));
		}
		for (const { messageId, uid } of deleted) {
			w.imap.expunge("INBOX", uid);
			await w.client.message.transitionPlacement(
				messageId,
				{ status: MessageStatus.active },
				{
					syncStatus: MessageSyncStatus.failed,
					abandonedMutation: MessageMutation.delete,
				},
			);
			await requestSearch(emitFrom(w.ctx()), w.account, messageId);
		}

		await push(w, 1, w.ctx(), deleted[0]);
		await w.client.message.update(deleted[1].messageId, {
			category: MessageCategory.newsletter,
		});
		await drain();

		for (const { messageId } of deleted) {
			assert.equal(await w.row(messageId), undefined);
		}
	});

	it("asks the account once for a folder that was emptied", async () => {
		const { w, inbox, drain } = await arrange();
		for (let mails = 0; mails < 30; mails += 1) await w.message(inbox);
		w.imap.empty("INBOX");
		await w.sync(inbox.mailboxId);
		w.imap.log.length = 0;

		assert.deepEqual(await drain(), ["SYNC_MESSAGES", "PLACEMENT_MOVE_PUSH"]);

		assert.deepEqual(
			await w.client.message.listAllByMailbox(inbox.mailboxId),
			[],
		);
		assert.ok(
			w.imap.log.length < 30,
			`${w.imap.log.length} commands for 30 mails`,
		);
	});

	it("goes together with many others, of which the store is asked for a part at a time", async () => {
		const { w, inbox, drain } = await arrange();
		await crowd(w, inbox);
		const kept = await w.message(inbox);
		for (const uid of w.imap.uids("INBOX")) {
			if (uid !== kept.uid) w.imap.expunge("INBOX", uid);
		}
		const { ctx, mails } = largestRead(w);

		await secondRound(w, inbox, ctx);
		await drain(ctx);

		assert.deepEqual(
			(await w.client.message.listAllByMailbox(inbox.mailboxId)).map(
				({ messageId }) => messageId,
			),
			[kept.messageId],
		);
		assert.ok(mails() <= 500, `${mails()} mails in one answer`);
	});

	it("is followed together with others, with one sync of their new folder", async () => {
		const { w, inbox } = await arrange();
		const projects = await w.folder("Projects");
		const moved = [await w.message(inbox), await w.message(inbox)];
		w.imap.empty("INBOX");
		for (const { messageIdHeader } of moved) {
			w.imap.deliver("Projects", mail(messageIdHeader));
		}
		await secondRound(w, inbox);
		const sent = w.queued().length;
		// The queue takes each sync at once, so none waits when the next is sent.
		w.queue.answer(async () => {
			const { type, eventId } = w.queued().at(-1) as Record<string, string>;
			if (type !== "SYNC_MESSAGES") return {};
			await w.client.mailboxLock.releaseLock(
				w.account.accountId,
				projects.mailboxId,
				SYNC_MESSAGES_PENDING,
				eventId,
			);
			return {};
		});

		await push(w, 1);

		for (const { messageId } of moved) {
			assert.equal((await w.row(messageId))?.mailboxId, projects.mailboxId);
		}
		const syncs = w
			.queued()
			.slice(sent)
			.filter(({ type }) => type === "SYNC_MESSAGES");
		assert.equal(syncs.length, 1);
	});

	it("is left to the next search while the folder that has it is being synced", async () => {
		const { w, inbox } = await arrange();
		const projects = await w.folder("Projects");
		const moved = await w.message(inbox);
		w.imap.expunge("INBOX", moved.uid);
		w.imap.deliver("Projects", mail(moved.messageIdHeader));
		await secondRound(w, inbox);
		const sent = w.queued().length;

		await w.client.mailboxLock.withMailboxLock(
			projects.mailboxId,
			"SYNC_MESSAGES",
			w.account.accountId,
			() => push(w, 1),
		);

		assert.equal((await w.row(moved.messageId))?.mailboxId, inbox.mailboxId);
		assert.deepEqual(
			w
				.queued()
				.slice(sent)
				.map(({ type, mailboxId }) => [type, mailboxId]),
			[["SYNC_MESSAGES", inbox.mailboxId]],
		);
		await secondRound(w, inbox);
		await push(w, 1);
		assert.equal((await w.row(moved.messageId))?.mailboxId, projects.mailboxId);
	});

	it("is left to the next search when one has very many others to follow", async () => {
		const { w, inbox } = await arrange();
		await w.folder("Projects");
		const moved: SeededMessage[] = [];
		while (moved.length < 301) moved.push(await w.message(inbox));
		w.imap.empty("INBOX");
		for (const { messageIdHeader } of moved) {
			w.imap.deliver("Projects", mail(messageIdHeader));
		}
		const left = async () =>
			(await w.client.message.listAllByMailbox(inbox.mailboxId)).length;
		await secondRound(w, inbox);
		const sent = w.queued().length;

		await push(w, 1);

		assert.equal(await left(), 1);
		assert.ok(
			w
				.queued()
				.slice(sent)
				.some(
					({ type, mailboxId }) =>
						type === "SYNC_MESSAGES" && mailboxId === inbox.mailboxId,
				),
		);
		await secondRound(w, inbox);
		await push(w, 1);
		assert.equal(await left(), 0);
	});
});

describe("while a host has the search for departed mail off", () => {
	const off = (w: World): ProcessContext => {
		const ctx = w.ctx();
		return {
			...ctx,
			config: { ...ctx.config, isDepartedMailSearched: false },
		};
	};

	it("no round asks for it and every row stays, until it is on again", async () => {
		const { w, inbox, drain } = await arrange();
		const kept = await w.message(inbox);
		const left = [await w.message(inbox), await w.message(inbox)];
		await w.sync(inbox.mailboxId);
		w.imap.expunge("INBOX", left[0].uid);
		await secondRound(w, inbox, off(w));
		w.imap.expunge("INBOX", left[1].uid);
		w.imap.renumber("INBOX", 777);
		// The first round sees the new numbers, the second gives them to the rows.
		for (let round = 0; round < 3; round += 1) {
			await secondRound(w, inbox, off(w));
		}

		assert.deepEqual(await drain(off(w)), []);
		for (const { messageId } of left) {
			assert.equal((await w.row(messageId))?.uid, 0);
			assert.equal((await w.threadRows(messageId)).length, 1);
		}

		await w.sync(inbox.mailboxId);
		await drain();

		for (const { messageId } of left) {
			assert.equal(await w.row(messageId), undefined);
		}
		assert.ok(await w.row(kept.messageId));
	});

	it("a mail that the user deleted comes back, and the app is told", async () => {
		const { w, inbox, drain } = await arrange();
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		const erased = await w.message(inbox);
		w.imap.expunge("INBOX", erased.uid);
		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			erased.messageId,
			w.account.accountId,
		);

		const searches = (await drain(off(w))).filter(
			(type) => type === "PLACEMENT_MOVE_PUSH",
		);

		assert.equal(searches.length, 1);
		assert.deepEqual(await placeOf(w, erased), [inbox.mailboxId, erased.uid]);
		assert.ok(await w.undoneAt());
	});

	it("a search that was sent before ends, also at its second look", async () => {
		const { w, inbox } = await arrange();
		const { messageId, uid } = await w.message(inbox);
		w.imap.expunge("INBOX", uid);
		await requestSearch(emitFrom(w.ctx()), w.account, messageId, {
			departedFrom: inbox.mailboxId,
			soughtBefore: [{ messageId, uid }],
		});

		await push(w, 1, off(w));
		await push(w, 2, off(w));

		assert.ok(await w.row(messageId));
		assert.ok(await w.undoneAt());
	});
});

describe("a mail without a Message-ID that left its folder without Remit", () => {
	it("goes when every mail in every folder was read and none can be it", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const erased = await w.unnamedMessage(inbox);
		await w.message(archive);
		w.imap.expunge("INBOX", erased.uid);

		await w.sync(inbox.mailboxId);
		await drain();

		assert.equal(await w.row(erased.messageId), undefined);
	});

	it("is followed when it was filed again on another day", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const moved = await w.unnamedMessage(inbox);
		await label(w, moved);
		w.imap.expunge("INBOX", moved.uid);
		const uid = w.imap.deliver("Archive", unnamedMail(), {
			internalDate: new Date("2026-01-01"),
		});

		await w.sync(inbox.mailboxId);
		await drain();

		assert.deepEqual(await placeOf(w, moved), [archive.mailboxId, uid]);
		assert.equal(await labels(w, moved), 1);
	});

	it("goes after a delete to Trash and a permanent delete, with few readings for many", async () => {
		const { w, inbox, archive, drain } = await arrange();
		const trash = await w.folder("Trash", {
			specialUse: MailboxSpecialUse.Trash,
		});
		await w.message(archive);
		const erased: SeededMessage[] = [];
		for (const folder of [inbox, trash]) {
			for (let mails = 0; mails < 10; mails += 1) {
				erased.push(
					await w.unnamedMessage(folder, `${folder.fullPath} ${mails}`),
				);
			}
		}
		w.imap.empty("INBOX");
		w.imap.empty("Trash");
		for (const { messageId } of erased) {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
				{ permanent: erased.findIndex((e) => e.messageId === messageId) >= 10 },
			);
		}
		w.imap.log.length = 0;

		await drain();

		for (const { messageId } of erased) {
			assert.equal(await w.row(messageId), undefined);
		}
		const readings = w.imap
			.commands("FETCH")
			.filter((line) => line.includes("Archive") && line.endsWith("ENVELOPE"));
		assert.ok(readings.length <= 2, `the Archive was read ${readings.length}×`);
	});

	it("is searched for after a delete, also when its category was written meanwhile", async () => {
		const { w, inbox, drain } = await arrange();
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		const erased = [
			await w.unnamedMessage(inbox, "first"),
			await w.unnamedMessage(inbox, "second"),
		];
		w.imap.empty("INBOX");
		for (const { messageId } of erased) {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
			);
		}
		// Each write comes right after the search for that mail was sent.
		w.queue.answer(async () => {
			const { type, messageId } = w.queued().at(-1) as Record<string, string>;
			if (type !== "PLACEMENT_MOVE_PUSH") return {};
			await w.client.message.update(messageId, {
				category: MessageCategory.newsletter,
			});
			return {};
		});

		await drain();

		for (const { messageId } of erased) {
			assert.equal(await w.row(messageId), undefined);
		}
	});

	it("is searched for once when many deletes end in doubt", async () => {
		const { w, inbox, archive, drain } = await arrange();
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		w.imap.deliver("Archive", unnamedMail("another"));
		await w.sync(archive.mailboxId);
		const erased: SeededMessage[] = [];
		for (let mails = 0; mails < 10; mails += 1) {
			erased.push(await w.unnamedMessage(inbox, `${mails}`));
		}
		w.imap.empty("INBOX");
		for (const { messageId } of erased) {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
			);
		}
		w.imap.justBefore.set("EXAMINE Archive", () => {
			w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
		});
		w.imap.log.length = 0;

		await drain();

		assert.equal(w.imap.commands("LIST").length, 1);
		for (const { messageId } of erased) {
			assert.equal(
				(await w.row(messageId))?.syncStatus,
				MessageSyncStatus.abandoned,
			);
		}
	});

	it("is searched for once by each group of deletes", async () => {
		const { w, inbox, drain } = await arrange();
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		w.imap.log.length = 0;

		for (const group of ["first", "second"]) {
			const erased: SeededMessage[] = [];
			for (let mails = 0; mails < 3; mails += 1) {
				erased.push(await w.unnamedMessage(inbox, `${group} ${mails}`));
			}
			w.imap.empty("INBOX");
			for (const { messageId } of erased) {
				await w.client.messageMove.deleteMessage(
					w.account.accountConfigId,
					messageId,
					w.account.accountId,
				);
			}
			w.imap.justBefore.set("EXAMINE Archive", () => {
				w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
			});
			await drain();
		}

		assert.equal(w.imap.commands("LIST").length, 2);
	});
});

describe("a labelled mail that left, with a copy of its own in the list", () => {
	const labelledIn = async () => {
		const a = await arrange();
		const trash = await a.w.folder("Trash", {
			specialUse: MailboxSpecialUse.Trash,
		});
		const old = await a.w.message(a.inbox);
		await label(a.w, old);
		/** Another program takes the labelled mail, and the searches run. */
		const leave = async (ctx?: ProcessContext) => {
			a.w.imap.expunge("INBOX", old.uid);
			await a.w.sync(a.inbox.mailboxId);
			await a.drain(ctx);
		};
		const assertStays = async () => {
			const row = await a.w.row(old.messageId);
			assert.equal(row?.status, MessageStatus.active);
			assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
			assert.equal(await labels(a.w, old), 1);
		};
		return { ...a, trash, old, leave, assertStays };
	};

	it("gives its labels to a copy, also one that the search doesn't show, and only once", async () => {
		const { w, archive, old, leave } = await labelledIn();
		const copy = await copyIn(w, archive, old);

		await leave(w.ctx({ pool: behind(w) }));

		assert.equal(await w.row(old.messageId), undefined);
		assert.deepEqual(await w.threadRows(old.messageId), []);
		const [given] = await w.client.messageLabel.listByMessageId(copy.messageId);
		assert.ok(given);

		await w.client.messageLabel.remove(copy.messageId, given.labelId);
		await push(w, 1);
		await push(w, 2);
		assert.equal(await labels(w, copy), 0);
	});

	it("gives nothing while it is still in its folder", async () => {
		const { w, inbox, archive, old } = await labelledIn();
		const copy = await copyIn(w, archive, old);

		await secondRound(w, inbox);
		await requestSearch(emitFrom(w.ctx()), w.account, old.messageId, {
			departedFrom: inbox.mailboxId,
		});
		await push(w, 1);

		assert.deepEqual(await placeOf(w, old), [inbox.mailboxId, old.uid]);
		assert.equal(await labels(w, old), 1);
		assert.equal(await labels(w, copy), 0);
	});

	it("chooses the copy listed last that is the same mail, and none in Trash or Junk while another is elsewhere", async () => {
		const { w, archive, trash, old, leave } = await labelledIn();
		const projects = await w.folder("Projects");
		const junk = await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
		const first = await copyIn(w, archive, old);
		const last = await copyIn(w, projects, old);
		const others = [
			first,
			await copyIn(w, archive, old, "[LIST] test"),
			await copyIn(w, trash, old),
			await copyIn(w, junk, old),
		];

		await leave();

		assert.equal(await w.row(old.messageId), undefined);
		assert.equal(await labels(w, last), 1);
		for (const other of others) assert.equal(await labels(w, other), 0);
	});

	it("gives its labels to a copy in Trash when no other row lists one elsewhere", async () => {
		const { w, trash, old, leave } = await labelledIn();
		const copy = await copyIn(w, trash, old);

		await leave();

		assert.equal(await w.row(old.messageId), undefined);
		assert.equal(await labels(w, copy), 1);
	});

	it("stays when the only copy outside Trash is another mail", async () => {
		const { w, archive, trash, old, leave, assertStays } = await labelledIn();
		const other = await copyIn(w, archive, old, "[LIST] test");
		const inTrash = await copyIn(w, trash, old);

		await leave();

		await assertStays();
		assert.equal(await labels(w, other), 0);
		assert.equal(await labels(w, inTrash), 0);
	});

	it("stays when its copy has left the server as well", async () => {
		const { w, archive, old, leave, assertStays } = await labelledIn();
		const copy = await copyIn(w, archive, old);
		w.imap.empty("Archive");

		await leave();

		await assertStays();
		assert.equal(await labels(w, copy), 0);
	});

	it("gives its labels to its own copy when the person deletes it together with another one", async () => {
		const { w, inbox, archive, old, drain } = await labelledIn();
		const mails = [old, await w.message(inbox)];
		const copies = [await copyIn(w, archive, old)];
		await w.client.messageLabel.apply({
			accountConfigId: w.account.accountConfigId,
			messageId: mails[1].messageId,
			labelId: "another label",
		});
		copies.push(await copyIn(w, archive, mails[1]));
		await drain();
		for (const { messageId } of mails) {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
			);
		}
		w.imap.empty("INBOX");

		await drain();

		for (const [at, { messageId }] of mails.entries()) {
			assert.equal(await w.row(messageId), undefined);
			assert.equal(await labels(w, copies[at]), 1);
		}
	});

	it("is left to its own delete by the search for another mail, also with an answered invitation", async () => {
		const { w, inbox, archive, old } = await labelledIn();
		const other = await w.message(inbox);
		await answerInvitation(w, old);
		const copy = await copyIn(w, archive, old);
		for (const { messageId } of [other, old]) {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				messageId,
				w.account.accountId,
				{ permanent: true },
			);
		}
		const jobs = w
			.queued()
			.filter(({ type }) => type === "MESSAGE_DELETE")
			.slice(-2);
		w.imap.empty("INBOX");
		for (const job of jobs) {
			await handleMessageDelete(job as never as MessageDeleteEvent, w.ctx(), 1);
		}

		await push(w, 1, w.ctx(), other);
		assert.equal(await w.row(other.messageId), undefined);
		assert.equal(
			(await w.row(old.messageId))?.syncStatus,
			MessageSyncStatus.failed,
		);

		await push(w, 1, w.ctx(), old);
		assert.equal(await w.row(old.messageId), undefined);
		assert.equal(await labels(w, copy), 0);
	});

	it("stays with an answered invitation, also when the person deletes it", async () => {
		const { w, archive, old, leave, drain, assertStays } = await labelledIn();
		await answerInvitation(w, old);
		const copy = await copyIn(w, archive, old);

		await leave();
		await assertStays();

		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			old.messageId,
			w.account.accountId,
		);
		await drain();
		await assertStays();
		assert.equal(await labels(w, copy), 0);
	});

	const passing: Record<
		string,
		(
			w: World,
			copy: MessageItem,
		) => Record<"begin" | "end", () => Promise<unknown>>
	> = {
		"the copy is on its way out": (w, { messageId }) => {
			const mark = (status: MessageItem["status"]) => () =>
				w.client.message.transitionPlacement(messageId, {}, { status });
			return {
				begin: mark(MessageStatus.deleting),
				end: mark(MessageStatus.active),
			};
		},
		"the folder of the copy is being deleted": (w, { mailboxId }) => {
			const { synced, deleting } = MailboxSyncStatus;
			type Status = MailboxItem["syncStatus"];
			const change = (from: Status, to: Status) => () =>
				w.client.mailbox.transition(w.account.accountId, mailboxId, {
					from: [from],
					to,
				});
			return {
				begin: change(synced, deleting),
				end: change(deleting, synced),
			};
		},
		"the folder of the copy is being renumbered": (w, { mailboxId }) => {
			const write = (cursorState: MailboxItem["cursorState"]) => () =>
				w.client.mailbox.update(w.account.accountId, mailboxId, {
					cursorState,
				});
			return {
				begin: write(MailboxCursorState.rebuilding),
				end: write(MailboxCursorState.normal),
			};
		},
	};
	for (const [name, change] of Object.entries(passing)) {
		it(`is tried again while ${name}, and by a later sync after the last try`, async () => {
			const { w, inbox, archive, old, leave } = await labelledIn();
			const copy = await copyIn(w, archive, old);
			const { begin, end } = change(w, copy);
			await begin();

			await assert.rejects(leave(), /asking once more/);
			await assert.rejects(push(w, 2), /asking once more/);
			await push(w, 3);
			assert.notEqual(
				(await w.row(old.messageId))?.syncStatus,
				MessageSyncStatus.abandoned,
			);
			assert.equal(await labels(w, old), 1);
			assert.equal(await labels(w, copy), 0);

			await end();
			const sent = w.queued().length;
			await secondRound(w, inbox);
			assert.deepEqual(
				w
					.queued()
					.slice(sent)
					.map(({ type }) => type),
				["PLACEMENT_MOVE_PUSH"],
			);
			await push(w, 1);
			assert.equal(await w.row(old.messageId), undefined);
			assert.equal(await labels(w, copy), 1);
		});
	}
});
