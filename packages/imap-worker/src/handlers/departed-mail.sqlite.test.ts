/** A folder in Remit lists the mail that the mail server lists in that folder (#2160). */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	MailboxSpecialUse,
	MailboxSyncStatus,
	MessageCategory,
	MessageMutation,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { eml, imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { ProcessContext } from "../context.js";
import type { SyncMailboxesEvent, SyncMessagesEvent } from "../events.js";
import { askFor, KINDS } from "../test-helpers/changes-of-place.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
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

const label = async (w: World, { messageId }: SeededMessage) =>
	w.client.messageLabel.apply({
		accountConfigId: w.account.accountConfigId,
		messageId,
		labelId: "label",
	});

const labels = async (w: World, { messageId }: SeededMessage) =>
	(await w.client.messageLabel.listByMessageId(messageId)).length;

const listed = async (w: World, { mailboxId }: MailboxItem) =>
	(await w.client.message.listAllByMailbox(mailboxId))
		.map(({ uid }) => uid)
		.sort((a, b) => a - b);

/** One sync of the folder list, and all rounds that it asks for. */
const syncFolders = async (w: World): Promise<void> => {
	const event: SyncMailboxesEvent = {
		type: "SYNC_MAILBOXES",
		explicitRequest: true,
		eventId: "folder sync",
		timestamp: Date.now(),
		accountId: w.account.accountId,
	};
	await syncMailboxes(event, w.ctx());
	await w.syncQueued();
};

const round = (
	w: World,
	{ mailboxId }: MailboxItem,
	missed?: string[],
	ctx: ProcessContext = w.ctx(),
): Promise<void> => {
	const event: SyncMessagesEvent = {
		type: "SYNC_MESSAGES",
		eventId: "round",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		mailboxId,
		missed,
	};
	return syncMessages(event, ctx);
};

const stored = (w: World, { mailboxId }: MailboxItem) =>
	w.client.mailbox.get(w.account.accountId, mailboxId);

const change = ({ imap }: World, verb: "MOVE" | "STORE" | "EXPUNGE" | "COPY") =>
	imap.commands(verb);

const assertServerUntouched = (w: World): void => {
	for (const verb of ["MOVE", "STORE", "EXPUNGE", "COPY"] as const) {
		assert.deepEqual(change(w, verb), []);
	}
};

for (const condstore of [true, false]) {
	describe(`a mail that another program took, ${condstore ? "with" : "without"} a change counter`, () => {
		const arrange = async () => {
			const w = await store.world();
			w.imap.condstore = condstore;
			const inbox = await w.folder("INBOX");
			const archive = await w.folder("Archive");
			const message = await w.message(inbox);
			const beside = await w.message(inbox);
			await syncFolders(w);
			return { w, inbox, archive, message, beside };
		};

		it("goes with its labels when it was deleted, and the mail beside it stays", async () => {
			const { w, inbox, message, beside } = await arrange();
			await label(w, message);
			await label(w, beside);
			w.imap.expunge("INBOX", message.uid);

			await syncFolders(w);

			assert.equal(await w.row(message.messageId), undefined);
			assert.equal(await labels(w, message), 0);
			assert.deepEqual(await listed(w, inbox), [beside.uid]);
			assert.equal(await labels(w, beside), 1);
			assert.ok(await w.undoneAt(), "the app reads its lists again");
			assertServerUntouched(w);
		});

		it("shows in the folder it was moved to, with its category and without its labels", async () => {
			const { w, inbox, archive, message, beside } = await arrange();
			await label(w, message);
			await w.client.message.update(message.messageId, {
				category: MessageCategory.newsletter,
			});
			w.imap.expunge("INBOX", message.uid);
			const uid = w.imap.deliver("Archive", mail(message.messageIdHeader));

			await syncFolders(w);

			const row = await w.row(message.messageId);
			assert.equal(row?.mailboxId, archive.mailboxId);
			assert.equal(row?.uid, uid);
			assert.equal(row?.category, MessageCategory.newsletter);
			assert.equal(await labels(w, message), 0);
			assert.deepEqual(await listed(w, inbox), [beside.uid]);
			assertServerUntouched(w);
		});

		it("goes when an earlier version left it in doubt", async () => {
			const { w, message } = await arrange();
			w.imap.expunge("INBOX", message.uid);
			await w.client.message.transitionPlacement(
				message.messageId,
				{ status: "active" },
				{ syncStatus: MessageSyncStatus.abandoned },
			);

			await syncFolders(w);

			assert.equal(await w.row(message.messageId), undefined);
		});

		it("leaves while the server hides it, and comes back when the server shows it again", async () => {
			const { w, inbox, message, beside } = await arrange();
			const { messages } = w.imap.folder("INBOX");
			const hidden = messages.get(message.uid);
			assert.ok(hidden);
			messages.delete(message.uid);

			await syncFolders(w);
			assert.deepEqual(await listed(w, inbox), [beside.uid]);

			messages.set(message.uid, hidden);
			await syncFolders(w);
			assert.deepEqual(await listed(w, inbox), [message.uid, beside.uid]);
			assertServerUntouched(w);
		});

		it("comes back also when the server hid the whole folder", async () => {
			const { w, inbox, message, beside } = await arrange();
			const { messages } = w.imap.folder("INBOX");
			const all = [...messages];
			messages.clear();

			await syncFolders(w);
			assert.deepEqual(await listed(w, inbox), []);

			for (const [uid, hidden] of all) messages.set(uid, hidden);
			await syncFolders(w);
			assert.deepEqual(await listed(w, inbox), [message.uid, beside.uid]);
		});
	});
}

describe("an answer that is not complete", () => {
	const arrange = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const message = await w.message(inbox);
		const beside = await w.message(inbox);
		await syncFolders(w);
		w.imap.expunge("INBOX", message.uid);
		return { w, inbox, message, beside };
	};
	/** The server lists only these UIDs, whatever it says that the folder holds. */
	const listing = (
		w: World,
		uids: number[],
		open: { total?: number } = {},
	): ProcessContext =>
		w.ctx({
			pool: w.connectVia(() => {
				const scope = w.scope();
				return {
					...scope,
					getConnection: async () => {
						const connection = await scope.getConnection();
						const { openBox, search } = connection;
						connection.search = async (criteria) =>
							criteria[0] === "ALL" ? uids : search(criteria);
						connection.openBox = async (...args) => {
							const box = await openBox(...args);
							const total = open.total ?? box.messages.total;
							return { ...box, messages: { ...box.messages, total } };
						};
						return connection;
					},
				};
			}),
		});

	it("removes nothing when the list is shorter than the folder, and the folder stays due", async () => {
		const { w, inbox, message, beside } = await arrange();
		const both = [message.messageId, beside.messageId];

		await round(w, inbox, both, listing(w, []));

		assert.ok(await w.row(message.messageId));
		assert.ok(await w.row(beside.messageId));
		assert.equal((await stored(w, inbox)).uidNext, 1);
		await syncFolders(w);
		assert.equal(await w.row(message.messageId), undefined);
		assert.ok(await w.row(beside.messageId));
	});

	it("removes nothing when only STATUS says that the folder holds more", async () => {
		const { w, inbox, message, beside } = await arrange();
		const both = [message.messageId, beside.messageId];

		await round(w, inbox, both, listing(w, [], { total: 0 }));

		assert.ok(await w.row(message.messageId));
		assert.ok(await w.row(beside.messageId));
	});

	it("removes nothing when the server doesn't say how much the folder holds", async () => {
		const { w, inbox, message } = await arrange();

		await round(
			w,
			inbox,
			[message.messageId],
			listing(w, [2], { total: Number.NaN }),
		);

		assert.ok(await w.row(message.messageId));
	});

	for (const verb of ["SEARCH", "EXAMINE"] as const) {
		it(`removes nothing and fails when the server refuses ${verb}`, async () => {
			const { w, inbox, message } = await arrange();
			w.imap.failNext[verb] = imapError("SERVERBUG", "try later");

			await assert.rejects(round(w, inbox, [message.messageId]));

			assert.ok(await w.row(message.messageId));
		});
	}

	it("removes nothing when the server renumbers the folder during the round", async () => {
		const { w, inbox, message, beside } = await arrange();
		w.imap.justBefore.set("EXAMINE INBOX", () => {
			w.imap.renumber("INBOX", 2);
		});

		await round(w, inbox, [message.messageId, beside.messageId]);

		assert.ok(await w.row(message.messageId));
		assert.ok(await w.row(beside.messageId));
	});
});

describe("a round that misses a mail", () => {
	it("removes it only when an earlier round missed it too", async () => {
		const w = await store.world();
		const work = await w.folder("Work");
		const first = await w.message(work);
		const second = await w.message(work);
		w.imap.empty("Work");

		await round(w, work, [first.messageId]);

		assert.equal(await w.row(first.messageId), undefined);
		assert.ok(await w.row(second.messageId));
		await w.syncQueued();
		assert.equal(await w.row(second.messageId), undefined);
	});

	it("goes on with the rest when more mail left than one round takes", async () => {
		const w = await store.world();
		const work = await w.folder("Work");
		for (let mails = 0; mails < 5; mails += 1) await w.message(work);
		await w.syncQueued();
		w.imap.empty("Work");
		const ctx = w.ctx();
		const small = { ...ctx, config: { ...ctx.config, headerBatchSize: 2 } };

		await round(w, work, undefined, small);
		for (const left of [3, 1, 0]) {
			const at = w.queued().findIndex(({ type }) => type === "SYNC_MESSAGES");
			const [{ body }] = w.queue.sent.splice(at, 1);
			await syncMessages(body as never, small);
			assert.equal((await listed(w, work)).length, left);
		}
	});

	it("does not take a mail for missing that arrives or moves in while the server lists the folder", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const work = await w.folder("Work");
		await w.message(inbox);
		const moving = await w.message(inbox);
		await w.message(work);
		await askFor("move", w, moving.messageId, inbox, work);

		await round(w, work, [moving.messageId]);

		assert.equal((await w.row(moving.messageId))?.mailboxId, work.mailboxId);
	});

	it("keeps a mail without a UID while its folder has a mail that can't be read", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const message = await w.message(inbox);
		const { messageId, uid } = message;
		await label(w, message);
		await syncFolders(w);
		// As a renumbering leaves a row that it found no mail for.
		await w.client.message.renumberUids(inbox.mailboxId, [
			{ messageId, uid, newUid: 0 },
		]);
		await w.client.mailbox.update(w.account.accountId, inbox.mailboxId, {
			lastSyncUid: uid + 1,
			highestModseq: "0",
			uidNext: 1,
		});
		w.imap.dropsFromNextFetch.add(uid);

		await round(w, inbox, [messageId]);
		assert.equal((await w.row(messageId))?.uid, 0);

		await syncFolders(w);
		assert.equal((await w.row(messageId))?.uid, uid);
		assert.equal(await labels(w, message), 1);
	});

	it("brings back the mail of a row that had the UID of another mail", async () => {
		const w = await store.world();
		await w.folder("INBOX");
		const work = await w.folder("Work");
		const left = await w.message(work);
		const wrong = await w.message(work);
		await w.client.message.renumberUids(work.mailboxId, [
			{ messageId: wrong.messageId, uid: wrong.uid, newUid: left.uid },
		]);
		await label(w, wrong);
		w.imap.expunge("Work", left.uid);

		await syncFolders(w);

		assert.equal(await w.row(left.messageId), undefined);
		assert.equal((await w.row(wrong.messageId))?.uid, wrong.uid);
		assert.equal(await labels(w, wrong), 1, "it never left its folder");
	});
});

describe("rows that share a UID the server no longer lists", () => {
	/** Every two mails that left share a UID, and so does each of the `wrong` ones that are still there. */
	const arrange = async (mails: { listed: number; left: number }) => {
		const w = await store.world();
		await w.folder("INBOX");
		const work = await w.folder("Work");
		const total = mails.listed + mails.left;
		for (let at = 1; at <= total; at += 1) {
			w.imap.deliver(
				"Work",
				eml({
					"Message-ID": `<${at}@example.com>`,
					Date: new Date(at * 1000).toUTCString(),
				}),
			);
		}
		await w.sync(work.mailboxId);
		await w.syncQueued();
		w.queue.sent.length = 0;

		const everyNth = total / mails.listed;
		const isListed = (uid: number) => uid % everyNth === 0;
		const rows = await w.client.message.listAllByMailbox(work.mailboxId);
		const { messages } = w.imap.folder("Work");
		const newest = Math.max(...messages.keys());
		const left = rows
			.map(({ uid }) => uid)
			.filter((uid) => !isListed(uid))
			.sort((a, b) => a - b);
		for (const uid of left) messages.delete(uid);
		const sharedWith = new Map(
			left.map((uid, at) => [uid, left[at - (at % 2)] ?? uid]),
		);
		const kept = rows.filter(({ uid }) => isListed(uid));
		const wrong = kept.slice(0, 3);
		for (const [at, { uid }] of wrong.entries()) {
			sharedWith.set(uid, left[at * 2] ?? uid);
		}
		await w.client.message.renumberUids(
			work.mailboxId,
			rows.map(({ messageId, uid }) => ({
				messageId,
				uid,
				newUid: sharedWith.get(uid) ?? uid,
			})),
		);
		for (const { messageId } of wrong) {
			await label(w, { messageId } as SeededMessage);
			await w.client.message.update(messageId, {
				category: MessageCategory.newsletter,
			});
		}
		w.imap.log.length = 0;

		const assertKept = async (): Promise<void> => {
			for (const { messageId, uid } of kept) {
				assert.equal((await w.row(messageId))?.uid, uid);
			}
			for (const { messageId } of wrong) {
				const row = await w.row(messageId);
				assert.equal(row?.category, MessageCategory.newsletter);
				assert.equal(await labels(w, { messageId } as SeededMessage), 1);
			}
		};
		/** Each time the folder is read from the top, the newest mail is fetched again. */
		const fullReads = () =>
			w.imap
				.commands("FETCH")
				.filter((line) => /^FETCH Work [\d,]+$/.test(line))
				.filter((line) => line.split(/[ ,]/).includes(String(newest))).length;
		return { w, work, kept, wrong, assertKept, fullReads };
	};

	/** The next round that waits in the queue. */
	const takeJob = (w: World): SyncMessagesEvent | undefined => {
		const at = w.queued().findIndex(({ type }) => type === "SYNC_MESSAGES");
		return at < 0
			? undefined
			: (w.queue.sent.splice(at, 1)[0]?.body as never as SyncMessagesEvent);
	};

	it("all go after one read of the folder, and the mail beside them keeps its rows", async (t) => {
		const { w, work, kept, assertKept, fullReads } = await arrange({
			listed: 400,
			left: 2400,
		});

		await round(w, work);
		let rounds = 1;
		for (let job = takeJob(w); job; job = takeJob(w)) {
			await syncMessages(job, w.ctx());
			if (job.mailboxId === work.mailboxId) rounds += 1;
		}

		t.diagnostic(`${rounds} rounds, ${fullReads()} full reads of the folder`);
		assert.equal((await listed(w, work)).length, kept.length);
		await assertKept();
		assert.equal(fullReads(), 1);
		assert.ok(rounds <= 20, `${rounds} rounds`);
		assertServerUntouched(w);
	});

	it("need no second read when every job comes twice, other syncs ask for the folder too, and new mail comes in", async () => {
		const { w, work, kept, assertKept, fullReads } = await arrange({
			listed: 10,
			left: 40,
		});
		const ctx = w.ctx();
		const small = { ...ctx, config: { ...ctx.config, headerBatchSize: 4 } };
		const arrived: number[] = [];

		await round(w, work, undefined, small);
		for (let job = takeJob(w), ran = 0; job; job = takeJob(w), ran += 1) {
			assert.ok(ran < 100, "the rounds keep asking for each other");
			await syncMessages(job, small);
			await syncMessages(job, small);
			if (ran % 4 > 0) continue;
			// This one doesn't know what the rounds before it missed.
			await round(w, work, undefined, small);
			if (arrived.length < 3) {
				arrived.push(w.imap.deliver("Work", mail(`<new ${ran}@example.com>`)));
			}
		}

		assert.equal((await listed(w, work)).length, kept.length + arrived.length);
		await assertKept();
		assert.equal(fullReads(), 1);
	});

	it("stay while a mail that can be their own is not read yet", async () => {
		const { w, work, wrong, assertKept } = await arrange({
			listed: 5,
			left: 10,
		});
		const [{ uid }] = wrong;

		await round(w, work);
		for (let job = takeJob(w); job; job = takeJob(w)) {
			w.imap.dropsFromNextFetch.add(uid);
			await syncMessages(job, w.ctx());
		}
		assert.ok((await listed(w, work)).length > 5, "nothing left yet");

		w.imap.dropsFromNextFetch.clear();
		await syncFolders(w);
		assert.equal((await listed(w, work)).length, 5);
		await assertKept();
	});
});

describe("a mail that another program moved from the inbox to Junk", () => {
	/** The sender is one that the person marked, so the spam check takes its mail out of Junk. */
	const arrange = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const junk = await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
		const message = await w.message(inbox);
		const { accountConfigId } = w.account;
		await w.client.address.updateAddress(
			accountConfigId,
			deriveAddressId(accountConfigId, "friend@example.com"),
			{ flags: { vip: { value: true, setAt: 1 } } },
		);
		const jobs = () =>
			w.queued().filter(({ type }) => type === "SYNC_MESSAGE_BODY");
		const readTexts = async (): Promise<void> => {
			for (const job of jobs()) {
				await syncMessageBody(job as never, w.ctx(), 1);
			}
		};
		await readTexts();
		w.queue.sent.length = 0;
		return { w, inbox, junk, message, readTexts };
	};

	it("stays there, and Remit moves nothing on the server", async () => {
		const { w, inbox, junk, message, readTexts } = await arrange();
		w.imap.expunge("INBOX", message.uid);
		const uid = w.imap.deliver("Junk", mail(message.messageIdHeader));

		// The round of the inbox was asked for before the mail moved, so nothing has
		// asked for one of Junk.
		await round(w, inbox);
		await w.syncQueued();
		await readTexts();

		const row = await w.row(message.messageId);
		assert.equal(row?.mailboxId, junk.mailboxId);
		assert.equal(row?.uid, uid);
		assert.ok(!w.queued().some(({ type }) => type === "PLACEMENT_MOVE_PUSH"));
		assertServerUntouched(w);
	});
});

const runChange = (w: World, ctx = w.ctx(), attempt = 1): Promise<void> => {
	const job = w
		.queued()
		.find(({ type }) =>
			["MESSAGE_MOVE", "MESSAGE_DELETE", "PLACEMENT_MOVE_PUSH"].includes(
				String(type),
			),
		) as never as { type: string };
	switch (job.type) {
		case "MESSAGE_MOVE":
			return handleMessageMove(job as never, ctx, attempt);
		case "MESSAGE_DELETE":
			return handleMessageDelete(job as never, ctx, attempt);
		default:
			return handlePlacementMovePush(job as never, ctx, attempt);
	}
};

const NOT_DONE = {
	"move to Trash": MessageMutation.delete,
	"permanent delete": MessageMutation.delete,
	move: MessageMutation.move,
	filing: MessageMutation.none,
};

for (const kind of KINDS) {
	describe(`a ${kind} that Remit gave up`, () => {
		const arrange = async () => {
			const w = await store.world();
			const inbox = await w.folder("INBOX");
			const travel = await w.folder("Travel");
			const trash = await w.folder("Trash", {
				specialUse: MailboxSpecialUse.Trash,
			});
			const message = await w.message(inbox);
			await label(w, message);
			const target = kind === "move to Trash" ? trash : travel;
			await syncFolders(w);
			w.queue.sent.length = 0;
			await askFor(kind, w, message.messageId, inbox, target);
			return { w, inbox, target, message };
		};

		it("removes the mail when neither folder has it", async () => {
			const { w, inbox, message } = await arrange();
			w.imap.expunge("INBOX", message.uid);

			await runChange(w);

			const row = await w.row(message.messageId);
			assert.equal(row?.mailboxId, inbox.mailboxId);
			assert.equal(row?.abandonedMutation, NOT_DONE[kind]);
			assert.ok(await w.undoneAt());
			await w.syncQueued();
			assert.equal(await w.row(message.messageId), undefined);
		});

		if (kind === "permanent delete") return;

		it("keeps its labels when the mail did arrive, also when the old folder is read first", async () => {
			const { w, inbox, target, message } = await arrange();
			w.imap.expunge("INBOX", message.uid);
			await runChange(w);
			const uid = w.imap.deliver(
				target.fullPath,
				mail(message.messageIdHeader),
			);
			await round(w, inbox, [message.messageId]);
			assert.equal(await w.row(message.messageId), undefined);

			await w.syncQueued();

			const row = await w.row(message.messageId);
			assert.equal(row?.mailboxId, target.mailboxId);
			assert.equal(row?.uid, uid);
			assert.equal(await labels(w, message), 1);
		});

		for (const gone of ["source", "target"] as const) {
			it(`keeps its labels when the mail did arrive and the ${gone} folder is gone`, async () => {
				const { w, inbox, target, message } = await arrange();
				const { accountId } = w.account;
				w.imap.expunge("INBOX", message.uid);
				const place = gone === "source" ? target : await w.folder("Third");
				w.imap.deliver(place.fullPath, mail(message.messageIdHeader));
				await w.client.mailbox.deleteOnceEmpty(
					await w.client.mailbox.get(
						accountId,
						(gone === "source" ? inbox : target).mailboxId,
					),
				);

				await runChange(w, w.ctx(), 2);
				await round(w, place);

				assert.equal(
					(await w.row(message.messageId))?.mailboxId,
					place.mailboxId,
				);
				assert.equal(await labels(w, message), 1);
			});
		}

		it("keeps its labels when the mail did arrive while its folder is renumbered", async () => {
			const { w, target, message } = await arrange();
			w.imap.expunge("INBOX", message.uid);
			w.imap.deliver(target.fullPath, mail(message.messageIdHeader));
			w.imap.renumber("INBOX", 2);

			await runChange(w, w.ctx(), 2);
			await w.syncQueued();
			await syncFolders(w);

			assert.equal(
				(await w.row(message.messageId))?.mailboxId,
				target.mailboxId,
			);
			assert.equal(await labels(w, message), 1);
		});
	});
}

describe("the labels of a mail", () => {
	it("stay when the server renumbers its folder", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await w.message(inbox);
		const message = await w.message(inbox);
		await label(w, message);
		await syncFolders(w);
		w.imap.expunge("INBOX", 1);
		w.imap.renumber("INBOX", 2);

		await syncFolders(w);
		await syncFolders(w);

		assert.equal((await w.row(message.messageId))?.uid, 1);
		assert.equal(await labels(w, message), 1);
	});
});

describe("a mail that lost its folder where folders are labels", () => {
	const arrange = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const allMail = await w.folder("[Gmail]/All Mail", {
			specialUse: MailboxSpecialUse.All,
		});
		/** The server has every mail in All Mail as well. */
		const receive = async (raw: Buffer) => {
			const uid = w.imap.deliver("INBOX", raw);
			const inAllMail = w.imap.deliver("[Gmail]/All Mail", raw);
			await round(w, inbox);
			const row = (
				await w.client.message.listAllByMailbox(inbox.mailboxId)
			).find((mail) => mail.uid === uid);
			assert.ok(row);
			const seeded = { messageId: row.messageId } as SeededMessage;
			return { ...seeded, uid, inAllMail };
		};
		return { w, inbox, allMail, receive };
	};

	it("shows in All Mail when it was archived, and goes when it was deleted", async () => {
		const { w, inbox, allMail, receive } = await arrange();
		const archived = await receive(mail("<archived@example.com>"));
		const deleted = await receive(mail("<deleted@example.com>"));
		await label(w, archived);
		await syncFolders(w);
		w.imap.expunge("INBOX", archived.uid);
		w.imap.expunge("INBOX", deleted.uid);
		w.imap.expunge("[Gmail]/All Mail", deleted.inAllMail);

		await syncFolders(w);

		const row = await w.row(archived.messageId);
		assert.equal(row?.mailboxId, allMail.mailboxId);
		assert.equal(row?.uid, archived.inAllMail);
		assert.equal(await labels(w, archived), 0);
		assert.equal(await w.row(deleted.messageId), undefined);
		assert.deepEqual(await listed(w, inbox), []);
		assertServerUntouched(w);
	});

	it("comes in as new in All Mail when nothing recognises it", async () => {
		const { w, allMail, receive } = await arrange();
		const archived = await receive(unnamedMail());
		await syncFolders(w);
		w.imap.expunge("INBOX", archived.uid);

		await syncFolders(w);
		await syncFolders(w);

		assert.deepEqual(await listed(w, allMail), [archived.inAllMail]);
	});

	it("stays while All Mail can't be read", async () => {
		const { w, inbox, receive } = await arrange();
		const archived = await receive(mail("<archived@example.com>"));
		await syncFolders(w);
		w.imap.expunge("INBOX", archived.uid);
		w.imap.justBefore.set("EXAMINE [Gmail]/All Mail", () => {
			w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
		});

		await assert.rejects(round(w, inbox, [archived.messageId]));

		assert.equal((await w.row(archived.messageId))?.mailboxId, inbox.mailboxId);
	});

	it("stays while All Mail is renumbered, and its folder stays due", async () => {
		const { w, inbox, allMail, receive } = await arrange();
		const archived = await receive(mail("<archived@example.com>"));
		await syncFolders(w);
		w.imap.expunge("INBOX", archived.uid);
		w.imap.renumber("[Gmail]/All Mail", 2);

		await round(w, inbox, [archived.messageId]);

		assert.equal((await w.row(archived.messageId))?.mailboxId, inbox.mailboxId);
		for (let syncs = 0; syncs < 3; syncs += 1) await syncFolders(w);
		assert.equal(
			(await w.row(archived.messageId))?.mailboxId,
			allMail.mailboxId,
		);
	});
});

describe("a folder that another program renamed or deleted", () => {
	const arrange = async () => {
		const w = await store.world();
		await w.folder("INBOX");
		const projects = await w.folder("Projects");
		const message = await w.message(projects);
		const { uri } = await w.client.storage.storeMessageBody({
			accountConfigId: w.account.accountConfigId,
			accountId: w.account.accountId,
			messageId: message.messageId,
			content: mail(message.messageIdHeader),
		});
		await w.client.message.update(message.messageId, {
			category: MessageCategory.newsletter,
			bodyStorageKey: uri,
		});
		await syncFolders(w);
		const hidden = () =>
			w.client.mailbox.findBySyncStatus(
				w.account.accountId,
				MailboxSyncStatus.gone,
			);
		return { w, projects, message, hidden, uri };
	};

	it("keeps the text and category of its mail when it was renamed", async () => {
		const { w, message, hidden, uri } = await arrange();
		w.imap.renameFolder("Projects", "Clients");

		for (let syncs = 0; syncs < 3; syncs += 1) await syncFolders(w);

		const clients = await w.client.mailbox.findByPath(
			w.account.accountId,
			"Clients",
		);
		const row = await w.row(message.messageId);
		assert.equal(row?.mailboxId, clients?.mailboxId);
		assert.equal(row?.category, MessageCategory.newsletter);
		assert.equal(row?.bodyStorageKey, uri);
		assert.deepEqual(await hidden(), []);
	});

	it("keeps its mail while the server refuses the folder that it was renamed to", async () => {
		const { w, message } = await arrange();
		w.imap.renameFolder("Projects", "Clients");
		w.imap.refusesStatus.add("Clients");

		for (let syncs = 0; syncs < 3; syncs += 1) await syncFolders(w);
		assert.ok(await w.row(message.messageId));

		w.imap.refusesStatus.clear();
		for (let syncs = 0; syncs < 3; syncs += 1) await syncFolders(w);
		const row = await w.row(message.messageId);
		assert.equal(row?.category, MessageCategory.newsletter);
		const clients = await w.client.mailbox.findByPath(
			w.account.accountId,
			"Clients",
		);
		assert.equal(row?.mailboxId, clients?.mailboxId);
	});

	it("keeps its mail while the server refuses another folder", async () => {
		const { w, message } = await arrange();
		w.imap.removeFolder("Projects");
		w.imap.refusesStatus.add("INBOX");

		for (let syncs = 0; syncs < 3; syncs += 1) await syncFolders(w);
		assert.ok(await w.row(message.messageId));

		w.imap.refusesStatus.clear();
		for (let syncs = 0; syncs < 2; syncs += 1) await syncFolders(w);
		assert.equal(await w.row(message.messageId), undefined);
	});

	it("goes with its mail once every other folder is read", async () => {
		const { w, projects, message, hidden } = await arrange();
		w.imap.removeFolder("Projects");
		const { accountId } = w.account;
		await syncFolders(w);
		const inbox = await w.client.mailbox.findByPath(accountId, "INBOX");
		assert.ok(inbox);
		const { initialSyncCompletedAt } = inbox;
		await w.client.mailbox.update(accountId, inbox.mailboxId, {
			initialSyncCompletedAt: 1,
		});

		await round(w, projects);
		assert.ok(await w.row(message.messageId), "the inbox is still to be read");

		await w.client.mailbox.update(accountId, inbox.mailboxId, {
			initialSyncCompletedAt,
		});
		await syncFolders(w);
		assert.equal(await w.row(message.messageId), undefined);
		assert.deepEqual(await hidden(), []);
	});
});

describe("the update", () => {
	it("clears an entry that was left behind in a folder without news", async () => {
		const w = await store.world();
		await w.folder("INBOX");
		const work = await w.folder("Work");
		const message = await w.message(work);
		await w.message(work);
		w.imap.expunge("Work", message.uid);
		// An earlier version read the folder to its end and left the row.
		await w.sync(work.mailboxId);
		w.queue.sent.length = 0;
		await w.client.mailboxLock.deleteByAccount(w.account.accountId);
		await syncFolders(w);
		assert.ok(await w.row(message.messageId), "nothing is due");

		store.runMigration("mail", "20261227090032_read_every_folder_once");
		await syncFolders(w);

		assert.equal(await w.row(message.messageId), undefined);
	});
});
