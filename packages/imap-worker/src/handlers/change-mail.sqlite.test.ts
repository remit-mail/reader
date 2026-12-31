import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { MailboxSpecialUse } from "@remit/domain-enums";
import { sqliteDatabasePathsFromEnv } from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import {
	endLostChanges,
	eraseMails,
	LOST_AFTER_MILLIS,
	MoveBrokenOffError,
	type MovedMail,
	moveMails,
	RefusedForNowError,
} from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { EraseMailEvent, MoveMailEvent } from "../events.js";
import { endLostChangesOf } from "../lost-changes.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { handleEraseMail } from "./erase-mail.js";
import { handleMoveMail } from "./move-mail.js";

let store: Awaited<ReturnType<typeof openStore>>;
before(async () => {
	store = await openStore();
});
after(() => store.close());

type Job = MoveMailEvent | EraseMailEvent;

interface Setup {
	w: World;
	inbox: MailboxItem;
	archive: MailboxItem;
	projects: MailboxItem;
	trash: MailboxItem;
	move: (
		m: SeededMessage,
		to: MailboxItem,
		from?: MailboxItem,
	) => Promise<MovedMail[]>;
	erase: (folder: MailboxItem, ...ms: SeededMessage[]) => Promise<string[]>;
	/** Takes the jobs that wait out of the queue. */
	jobs: () => Job[];
	run: (job: Job, receiveCount?: number) => Promise<void>;
	/** All jobs, then the rounds until nothing asks for more. */
	settle: () => Promise<void>;
	place: (m: SeededMessage) => Promise<unknown>;
	notMade: (m: SeededMessage) => Promise<string | undefined>;
}

const setup = async (): Promise<Setup> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const archive = await w.folder("Archive");
	const projects = await w.folder("Projects");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const { accountId } = w.account;
	const deps = {
		message: w.client.message,
		mailbox: w.client.mailbox,
		queue: w.queue.fifo,
	} as Parameters<typeof moveMails>[0];
	const names = new Map(
		[inbox, archive, projects, trash].map((f) => [f.mailboxId, f.fullPath]),
	);
	const jobs = () => {
		const isJob = ({ body }: { body: Record<string, unknown> }) =>
			body.type === "MOVE_MAIL" || body.type === "ERASE_MAIL";
		const waiting = w.queue.sent
			.filter(isJob)
			.map(({ body }) => body as unknown as Job);
		const rest = w.queue.sent.filter((sent) => !isJob(sent));
		w.queue.sent.splice(0, w.queue.sent.length, ...rest);
		return waiting;
	};
	const run = (job: Job, receiveCount = 1) =>
		job.type === "MOVE_MAIL"
			? handleMoveMail(job, w.ctx(), receiveCount)
			: handleEraseMail(job, w.ctx(), receiveCount);
	return {
		w,
		inbox,
		archive,
		projects,
		trash,
		move: (m, to, from) =>
			moveMails(deps, accountId, [m.messageId], {
				to: to.mailboxId,
				from: from?.mailboxId,
			}),
		erase: (folder, ...ms) =>
			eraseMails(
				deps,
				accountId,
				folder.mailboxId,
				ms.map((m) => m.messageId),
			),
		jobs,
		run,
		settle: async () => {
			for (const job of jobs()) await run(job);
			await w.syncQueued();
		},
		place: async (m) => {
			const [place] = await w.client.message.placesOf([m.messageId]);
			if (!place) return "gone";
			const server = `${names.get(place.mailboxId)}/${place.uid}`;
			const listed = names.get(place.listedIn);
			return `${server} listed in ${place.isHidden ? "nothing" : listed}`;
		},
		notMade: async (m) => (await w.row(m.messageId))?.abandonedMutation,
	};
};

/** What another mail program does: the mail gets a new number in the other folder. */
const moveElsewhere = (
	s: Setup,
	m: SeededMessage,
	from: string,
	to: string,
) => {
	const [found] = s.w.imap
		.messages(from)
		.filter((held) => held.messageIdHeader === m.messageIdHeader);
	assert.ok(found, `the mail is in ${from}`);
	s.w.imap.expunge(from, found.uid);
	s.w.imap.deliver(to, found.raw);
};

const rowsOf = async (s: Setup, folder: MailboxItem) =>
	(await s.w.client.message.listAllByMailbox(folder.mailboxId)).length;

describe("one way to move a mail", () => {
	it("changes only the listing, and the server and the row follow", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		assert.equal(await s.place(m), "INBOX/1 listed in Archive");
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
		assert.deepEqual(s.w.imap.uids("INBOX"), []);
		assert.equal(await rowsOf(s, s.archive), 1);
	});

	it("does no harm when its jobs come twice, late and in the wrong order", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		await s.move(m, s.projects);
		await s.move(m, s.trash);
		const jobs = s.jobs();
		assert.equal(jobs.length, 3);
		for (const job of [...jobs].reverse()) await s.run(job);
		for (const job of jobs) await s.run(job);
		assert.equal(await s.place(m), "Trash/1 listed in Trash");
		assert.equal(s.w.imap.commands("MOVE").length, 1);
	});

	it("sends nothing for a move that was undone before its job ran", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.trash);
		await s.move(m, s.inbox);
		await s.settle();
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.deepEqual(s.w.imap.commands("MOVE"), []);
	});

	it("leaves its listing alone when the person changes their mind during the move", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		const [first] = s.jobs();
		await s.move(m, s.projects);
		await s.run(first as Job);
		await s.settle();
		assert.equal(await s.place(m), "Projects/1 listed in Projects");
		assert.equal(s.w.imap.commands("MOVE").length, 1);
	});

	it("lists the mail where it is when the server refuses", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		s.w.imap.ignoreNext.add("MOVE");
		await s.settle();
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(m), "move");
	});

	it("lists the mail where it is at once when there is no answer", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		s.w.imap.failNext.MOVE = new Error("the server took too long");
		await s.settle();
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(m), "move");
		assert.equal(s.w.imap.commands("MOVE").length, 1);
	});

	it("tries once more at once when the connection drops, and no more", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		s.w.imap.dropNext.add("MOVE");
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");

		await s.move(m, s.projects);
		s.w.imap.dropNext.add("MOVE");
		s.w.imap.failNext.MOVE = new Error("the server took too long");
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
		assert.equal(await s.notMade(m), "move");
	});

	it("isn't sent by a job that was cut off, and an erase isn't either", async () => {
		const s = await setup();
		const moved = await s.w.message(s.inbox);
		const erased = await s.w.message(s.trash);
		await s.move(moved, s.archive);
		await s.erase(s.trash, erased);
		for (const job of s.jobs()) await s.run(job, 2);
		assert.equal(await s.place(moved), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(moved), "move");
		assert.equal(await s.place(erased), "Trash/1 listed in Trash");
		assert.equal(await s.notMade(erased), "delete");
		assert.deepEqual(s.w.imap.commands("MOVE"), []);
		assert.deepEqual(s.w.imap.commands("EXPUNGE"), []);
	});

	it("ends at once when the server takes no more for now, and stays signed in", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		s.w.imap.justBefore.set("MOVE INBOX 1 Archive", () => {
			s.w.imap.drops += 1;
		});
		s.w.imap.failNext.MOVE = new RefusedForNowError("LIMIT");
		await s.settle();
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(m), "move");
		const { accountId, connectionState } = s.w.account;
		const account = await s.w.client.account.get(accountId);
		assert.equal(account.connectionState, connectionState);
	});

	it("finds a mail that the server moved without saying so, with its labels", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		s.w.imap.uidplus = false;
		await s.move(m, s.archive);
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
		assert.equal(await s.notMade(m), "none");
		assert.equal(await rowsOf(s, s.archive), 1);
	});

	it("finds a mail that arrived after all, when the answer got lost for good", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		const [job] = s.jobs();
		s.w.imap.failNext.MOVE = new Error("the connection closed");
		moveElsewhere(s, m, "INBOX", "Archive");
		await s.run(job as Job);
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		await s.w.syncQueued();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
	});

	it("follows another program that moved or erased the mail first", async () => {
		const s = await setup();
		const moved = await s.w.message(s.inbox);
		const erased = await s.w.message(s.inbox);
		await s.move(moved, s.archive);
		await s.move(erased, s.archive);
		moveElsewhere(s, moved, "INBOX", "Projects");
		s.w.imap.expunge("INBOX", erased.uid);
		await s.w.sync(s.projects.mailboxId);
		await s.settle();
		await s.w.sync(s.inbox.mailboxId);
		await s.w.syncQueued();
		assert.equal(await s.place(moved), "Projects/1 listed in Projects");
		assert.equal(await s.place(erased), "gone");
	});

	it("touches nothing in a folder that was made again at the same path", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		s.w.imap.empty("INBOX");
		s.w.imap.setUidValidity("INBOX", 2);
		const stranger = s.w.imap.deliver("INBOX", mail("<stranger@example.com>"), {
			uid: m.uid,
		});
		await s.settle();
		assert.deepEqual(s.w.imap.uids("INBOX"), [stranger]);
		assert.deepEqual(s.w.imap.uids("Archive"), []);
	});

	it("keeps mail apart that has the same number in both folders, while the move waits", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		const other = await s.w.message(s.archive);
		assert.equal(m.uid, other.uid);
		await s.move(m, s.archive);
		s.w.imap.store("Archive", [other.uid], ["\\Seen"]);
		await s.w.sync(s.archive.mailboxId);
		await s.w.sync(s.inbox.mailboxId);
		assert.equal(await s.place(m), "INBOX/1 listed in Archive");
		assert.equal(await s.place(other), "Archive/1 listed in Archive");
		await s.settle();
		assert.equal(await s.place(m), "Archive/2 listed in Archive");
	});

	it("makes no second row when a round sees the mail in both folders at once", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		const jobs = s.jobs();
		const arrived = s.w.imap.deliver("Archive", mail(m.messageIdHeader));
		await s.w.sync(s.archive.mailboxId);
		assert.equal(await rowsOf(s, s.archive), 0);
		s.w.imap.expunge("INBOX", m.uid);
		for (const job of jobs) await s.run(job);
		await s.w.syncQueued();
		assert.equal(await s.place(m), `Archive/${arrived} listed in Archive`);
		assert.equal(await rowsOf(s, s.archive), 1);
	});

	it("sends the job again when an earlier call stopped before it did", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.w.client.message.listIn(
			m.messageId,
			s.inbox.mailboxId,
			s.archive.mailboxId,
		);
		await s.move(m, s.archive);
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
	});

	it("lists the mail where it was, unmarked, when nothing could be queued", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		s.w.refuseSends(new Error("no queue"));
		await assert.rejects(s.move(m, s.archive), /no queue/);
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(m), "none");
	});
});

describe("one way to erase mail", () => {
	it("erases one mail, or many, and only those that were confirmed", async () => {
		const s = await setup();
		const a = await s.w.message(s.trash);
		const b = await s.w.message(s.trash);
		const c = await s.w.message(s.trash);
		assert.deepEqual(await s.erase(s.trash, a, b), [a.messageId, b.messageId]);
		assert.equal(await s.place(a), "Trash/1 listed in nothing");
		const late = s.w.imap.deliver("Trash", mail("<late@example.com>"));
		await s.settle();
		assert.equal(await s.place(a), "gone");
		assert.equal(await s.place(b), "gone");
		assert.equal(await s.place(c), "Trash/3 listed in Trash");
		assert.deepEqual(s.w.imap.uids("Trash"), [c.uid, late]);
	});

	it("leaves out a mail that is still on its way into the folder, or out of it", async () => {
		const s = await setup();
		const into = await s.w.message(s.inbox);
		const outOf = await s.w.message(s.trash);
		await s.move(into, s.trash);
		await s.move(outOf, s.inbox);
		assert.deepEqual(await s.erase(s.trash, into, outOf), []);
		await s.settle();
		assert.equal(await s.place(into), "Trash/2 listed in Trash");
		assert.equal(await s.place(outOf), "INBOX/2 listed in INBOX");
	});

	it("gives a mail back that another program took out of the folder first", async () => {
		const s = await setup();
		const m = await s.w.message(s.trash);
		await s.erase(s.trash, m);
		const [job] = s.jobs();
		moveElsewhere(s, m, "Trash", "INBOX");
		await s.run(job as Job);
		assert.equal(await s.place(m), "Trash/1 listed in nothing");
		await s.w.sync(s.inbox.mailboxId);
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		await s.run(job as Job);
		assert.deepEqual(s.w.imap.uids("INBOX"), [1]);
	});

	it("erases nothing in a folder that got new numbers or was made again", async () => {
		const s = await setup();
		const m = await s.w.message(s.trash);
		await s.erase(s.trash, m);
		s.w.imap.setUidValidity("Trash", 2);
		await s.settle();
		assert.equal(await s.place(m), "Trash/1 listed in Trash");
		assert.equal(await s.notMade(m), "delete");
		assert.deepEqual(s.w.imap.uids("Trash"), [1]);
	});

	it("asks again when the folder was read anew since the question", async () => {
		const s = await setup();
		const m = await s.w.message(s.trash);
		await s.erase(s.trash, m);
		const [job] = s.jobs();
		s.w.imap.renumber("Trash", 2);
		await s.w.sync(s.trash.mailboxId);
		await s.w.sync(s.trash.mailboxId);
		await s.run(job as Job);
		assert.equal(await s.place(m), "Trash/1 listed in Trash");
		assert.deepEqual(s.w.imap.uids("Trash"), [1]);
	});

	it("erases no other mail that stands at the number of the row", async () => {
		const s = await setup();
		const m = await s.w.message(s.trash);
		const stranger = await s.w.message(s.trash);
		await s.w.client.message.renumberUids(s.trash.mailboxId, [
			{ messageId: m.messageId, uid: m.uid, newUid: 9 },
		]);
		s.w.imap.expunge("Trash", m.uid);
		s.w.imap.expunge("Trash", stranger.uid);
		s.w.imap.deliver("Trash", mail(stranger.messageIdHeader), { uid: 9 });
		await s.erase(s.trash, m);
		await s.settle();
		assert.deepEqual(s.w.imap.uids("Trash"), [9]);
	});

	it("tells mails without a Message-ID apart by what is in them", async () => {
		const s = await setup();
		const m = await s.w.unnamedMessage(s.trash);
		const other = await s.w.unnamedMessage(s.trash, "another");
		s.w.imap.expunge("Trash", other.uid);
		s.w.imap.deliver("Trash", unnamedMail("a longer one"), { uid: other.uid });
		await s.erase(s.trash, m, other);
		await s.settle();
		assert.deepEqual(s.w.imap.uids("Trash"), [other.uid]);
	});

	it("keeps a mail of which the person wants a second row elsewhere", async () => {
		const s = await setup();
		const m = await s.w.message(s.trash);
		const second = await s.w.message(s.trash);
		await s.w.client.message.renumberUids(s.trash.mailboxId, [
			{ messageId: second.messageId, uid: second.uid, newUid: m.uid },
		]);
		await s.move(second, s.inbox);
		await s.erase(s.trash, m);
		const erase = s.jobs().filter(({ type }) => type === "ERASE_MAIL");
		for (const job of erase) await s.run(job);
		assert.deepEqual(s.w.imap.uids("Trash"), [1, 2]);
	});

	it("lists the mail again at once when the server refuses, or gives no answer", async () => {
		for (const failure of [
			imapError("NOPERM", "not allowed"),
			new Error("the server took too long"),
		]) {
			const s = await setup();
			const m = await s.w.message(s.trash);
			await s.erase(s.trash, m);
			s.w.imap.failNext.EXPUNGE = failure;
			await s.settle();
			assert.equal(await s.place(m), "Trash/1 listed in Trash");
			assert.equal(await s.notMade(m), "delete");
			assert.deepEqual(s.w.imap.uids("Trash"), [1]);
		}
	});

	it("takes no mail along that another program marked", async () => {
		const s = await setup();
		s.w.imap.uidplus = false;
		const m = await s.w.message(s.trash);
		const marked = await s.w.message(s.trash);
		s.w.imap.store("Trash", [marked.uid], ["\\Deleted"]);
		await s.erase(s.trash, m);
		await s.settle();
		assert.equal(s.w.imap.uids("Trash").length, 2);
		assert.equal(await s.notMade(m), "delete");
	});
});

describe("a server without MOVE", () => {
	it("gets no second copy when the first move stopped halfway", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		const [job] = s.jobs();
		s.w.imap.failNext.MOVE = new MoveBrokenOffError("INBOX", "Archive");
		await s.run(job as Job);
		assert.equal(await s.notMade(m), "move");
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
	});
});

describe("a move that Remit decides", () => {
	const file = (s: Setup, m: SeededMessage, to: MailboxItem) => {
		const { message, mailbox } = s.w.client;
		return moveMails(
			{ message, mailbox, queue: s.w.queue.fifo } as Parameters<
				typeof moveMails
			>[0],
			s.w.account.accountId,
			[m.messageId],
			{
				to: to.mailboxId,
				from: s.inbox.mailboxId,
				reason: { movedByRemit: true, placementDecidedAt: 7 },
			},
		);
	};

	it("stores its reason, which goes when the move was not made", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await file(s, m, s.projects);
		const row = await s.w.row(m.messageId);
		assert.equal(row?.movedByRemit, true);
		assert.equal(row?.placementDecidedAt, 7);
		const [job] = s.jobs();
		s.w.imap.failNext.MOVE = imapError("NOPERM", "not allowed");
		await s.run(job as Job);
		assert.equal((await s.w.row(m.messageId))?.movedByRemit, false);
		assert.equal(await s.notMade(m), "move");
	});

	it("loses to a folder that the person chose meanwhile", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.move(m, s.archive);
		assert.deepEqual(await file(s, m, s.projects), []);
		await s.settle();
		assert.equal(await s.place(m), "Archive/1 listed in Archive");
		assert.equal((await s.w.row(m.messageId))?.movedByRemit, false);
	});
});

describe("a folder that has to be read again", () => {
	it("keeps its mail, and the move ends", async () => {
		const s = await setup();
		const m = await s.w.message(s.inbox);
		await s.w.client.mailbox.update(s.w.account.accountId, s.inbox.mailboxId, {
			cursorState: "cursor_invalid",
		});
		await s.move(m, s.projects);
		for (const job of s.jobs()) await s.run(job);
		assert.equal(await s.place(m), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(m), "move");
	});
});

describe("a change whose job was lost", () => {
	const end = (s: Setup, since: number) =>
		endLostChanges(
			s.w.client.message,
			[s.inbox.mailboxId, s.trash.mailboxId],
			since,
		);

	it("ends, and the mail is listed where it is", async () => {
		const s = await setup();
		const moved = await s.w.message(s.inbox);
		const erased = await s.w.message(s.trash);
		await s.move(moved, s.projects);
		await s.erase(s.trash, erased);
		const jobs = s.jobs();
		assert.equal(await end(s, Date.now() - 60_000), 0);
		assert.equal(await end(s, Date.now()), 2);
		assert.equal(await s.place(moved), "INBOX/1 listed in INBOX");
		assert.equal(await s.notMade(moved), "move");
		assert.equal(await s.place(erased), "Trash/1 listed in Trash");
		assert.equal(await s.notMade(erased), "delete");
		for (const job of jobs) await s.run(job);
		assert.deepEqual(s.w.imap.uids("INBOX"), [1]);
		assert.deepEqual(s.w.imap.uids("Trash"), [1]);
	});

	it("erases no mail that is shown again while the job is at work", async () => {
		const s = await setup();
		const m = await s.w.unnamedMessage(s.trash);
		// The server added a header, so the job reads the whole mail to recognise it.
		const filed = Buffer.concat([Buffer.from("X-Filed: 1\r\n"), unnamedMail()]);
		s.w.imap.expunge("Trash", m.uid);
		s.w.imap.deliver("Trash", filed, { uid: m.uid });
		await s.erase(s.trash, m);
		s.w.imap.onFetchBody = async () => {
			await end(s, Date.now());
		};
		await s.settle();
		assert.deepEqual(s.w.imap.uids("Trash"), [1]);
		assert.equal(await s.place(m), "Trash/1 listed in Trash");
	});

	it("is found by the scheduler after an hour, also in a folder that is gone", async () => {
		const s = await setup();
		const erased = await s.w.message(s.trash);
		const moved = await s.w.message(s.projects);
		await s.erase(s.trash, erased);
		await s.move(moved, s.archive);
		await s.w.client.mailbox.deleteOnceEmpty(s.projects);
		s.jobs();
		const check = (now: number) =>
			endLostChangesOf(s.w.client, s.w.account, now);

		await check(Date.now());
		assert.equal(await s.place(erased), "Trash/1 listed in nothing");
		assert.equal(await s.w.undoneAt(), undefined);

		await check(Date.now() + LOST_AFTER_MILLIS);
		assert.equal(await s.place(erased), "Trash/1 listed in Trash");
		assert.ok(await s.w.undoneAt());
		assert.equal(await s.w.isRefused(), true);
		assert.equal(await s.notMade(moved), "move");
	});

	it("does not wait any more once it was taken back or answered", async () => {
		const s = await setup();
		const back = await s.w.message(s.inbox);
		const gone = await s.w.message(s.inbox);
		await s.move(back, s.projects);
		await s.move(back, s.inbox);
		await s.move(gone, s.projects);
		s.w.imap.expunge("INBOX", gone.uid);
		for (const job of s.jobs()) await s.run(job);
		for (const m of [back, gone]) {
			assert.equal((await s.w.row(m.messageId))?.status, "active");
		}
		await s.settle();
		assert.equal(await s.place(gone), "gone");
	});
});

describe("a folder that is being deleted", () => {
	it("lets no mail out or in", async () => {
		const s = await setup();
		const out = await s.w.message(s.projects);
		const into = await s.w.message(s.inbox);
		await s.w.client.mailboxQueue.deleteMailbox(
			s.projects.mailboxId,
			s.w.account.accountId,
			{ permanent: true },
		);
		assert.deepEqual(await s.move(out, s.archive), []);
		assert.deepEqual(await s.move(into, s.projects), []);
		assert.equal(await s.place(into), "INBOX/1 listed in INBOX");
	});
});

describe("the update", () => {
	/** How the release before this one wrote a change that waits. */
	const waitInOldForm = (
		m: SeededMessage,
		status: "moving" | "deleting",
		{
			from,
			to,
			listedIn = to,
		}: Record<"from" | "to", MailboxItem> & {
			listedIn?: MailboxItem;
		},
	) => {
		const database = openSqlite({
			filename: sqliteDatabasePathsFromEnv().mail,
			mode: "open",
		});
		database.exec(`
			UPDATE message SET status = '${status}', mailbox_id = '${to.mailboxId}',
				original_mailbox_id = '${from.mailboxId}', original_uid = uid
			WHERE message_id = '${m.messageId}';
			UPDATE thread_message SET mailbox_id = '${listedIn.mailboxId}',
				is_deleted = ${status === "deleting" ? 1 : 0}
			WHERE message_id = '${m.messageId}';
		`);
		database.close();
	};

	/** Two columns that a later migration drops. */
	const addOldColumns = () => {
		const database = openSqlite({
			filename: sqliteDatabasePathsFromEnv().mail,
			mode: "open",
		});
		database.exec(`
			ALTER TABLE message ADD COLUMN original_uid integer;
			ALTER TABLE message ADD COLUMN sync_status text DEFAULT 'synced' NOT NULL;
		`);
		database.close();
	};

	it("lists each mail that waited where it is", async () => {
		const s = await setup();
		addOldColumns();
		const { w, inbox, archive, projects, trash } = s;
		const { accountId } = w.account;
		const gone = await w.folder("Gone");
		const filed = await w.message(inbox);
		const cutOff = await w.message(inbox);
		const made = await w.message(inbox);
		const erased = await w.message(trash);
		const lost = await w.message(gone);
		waitInOldForm(filed, "moving", { from: inbox, to: projects });
		waitInOldForm(cutOff, "moving", {
			from: inbox,
			to: trash,
			listedIn: inbox,
		});
		waitInOldForm(made, "moving", { from: inbox, to: projects });
		moveElsewhere(s, made, "INBOX", "Projects");
		waitInOldForm(erased, "deleting", { from: trash, to: trash });
		await w.client.mailbox.deleteOnceEmpty(gone);
		waitInOldForm(lost, "moving", { from: gone, to: projects });

		store.runMigration(
			"mail",
			"20261227211956_mail_stands_where_the_server_has_it",
		);
		const isReadAgain = async ({ mailboxId }: MailboxItem) =>
			(await w.client.mailbox.get(accountId, mailboxId)).cursorState ===
			"cursor_invalid";
		assert.equal(await isReadAgain(archive), false);
		for (const folder of [inbox, projects, trash]) {
			assert.ok(await isReadAgain(folder));
			await w.sync(folder.mailboxId);
		}
		store.runMigration("mail", "20261228110000_end_changes_that_wait");
		await s.settle();

		assert.equal(await s.place(filed), "INBOX/1 listed in INBOX");
		assert.equal(await s.place(cutOff), "INBOX/2 listed in INBOX");
		assert.equal(await s.place(made), "Projects/1 listed in Projects");
		assert.equal(await s.place(lost), "gone");
		assert.equal(await s.place(erased), "Trash/1 listed in Trash");
		assert.deepEqual(w.imap.commands("MOVE"), []);
		assert.equal(await s.notMade(filed), "move");
		assert.equal(await s.notMade(cutOff), "move");
		for (const m of [filed, cutOff, made, erased]) {
			assert.equal((await w.row(m.messageId))?.status, "active");
		}
	});
});
