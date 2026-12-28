import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import {
	type AccountItem,
	filterRuleFromClauses,
	type MailboxItem,
} from "@remit/data-ports";
import {
	AccountService,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	MailboxSpecialUse,
} from "@remit/domain-enums";
import { RefusedForNowError } from "@remit/mailbox-service/types";
import type { ProcessContext } from "../context.js";
import type {
	SyncMailboxesEvent,
	SyncMessageBodyEvent,
	SyncMessagesEvent,
	WorkerEvent,
} from "../events.js";
import { processEvent } from "../processor.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessageBody } from "./sync-message-body.js";
import { syncMessages } from "./sync-messages.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/**
 * A batch of two mails, so a handful of mails takes several jobs. One mail at a time,
 * because the storage takes the file of a second one for a left-over once the clock of
 * a test has moved on.
 */
const smallBatches = (w: World, client = w.client): ProcessContext => {
	const ctx = w.ctx({ client });
	return {
		...ctx,
		config: {
			...ctx.config,
			bodyBatchSize: 2,
			bodyProcessConcurrency: 1,
			headerBatchSize: 3,
		},
	};
};

const textJobs = (w: World): SyncMessageBodyEvent[] =>
	w
		.queued()
		.filter(({ type }) => type === "SYNC_MESSAGE_BODY")
		.map((job) => job as unknown as SyncMessageBodyEvent);

const jobsForOldMail = (w: World) =>
	textJobs(w).filter(({ isOldMail }) => isOldMail);

const takeTextJob = (w: World): SyncMessageBodyEvent | undefined => {
	const at = w.queue.sent.findIndex(
		({ body }) => body.type === "SYNC_MESSAGE_BODY",
	);
	if (at === -1) return undefined;
	const [{ body }] = w.queue.sent.splice(at, 1);
	return body as unknown as SyncMessageBodyEvent;
};

const runTextJobs = async (w: World) => {
	const ran: SyncMessageBodyEvent[] = [];
	for (let job = takeTextJob(w); job; job = takeTextJob(w)) {
		assert.ok(ran.length < 100, "the jobs keep asking for each other");
		await syncMessageBody(job, smallBatches(w), 1);
		ran.push(job);
	}
	return ran;
};

const listOnce = (w: World, mailboxId: string) => {
	const event: SyncMessagesEvent = {
		type: "SYNC_MESSAGES",
		eventId: `list-${mailboxId}`,
		timestamp: Date.now(),
		accountId: w.account.accountId,
		mailboxId,
	};
	return syncMessages(event, smallBatches(w));
};

const listAll = async (w: World, mailboxId: string) => {
	for (let round = 0; round < 6; round++) await listOnce(w, mailboxId);
};

const accountSync = (w: World) => {
	const event: SyncMailboxesEvent = {
		type: "SYNC_MAILBOXES",
		eventId: "account-sync",
		timestamp: Date.now(),
		accountId: w.account.accountId,
		explicitRequest: true,
	};
	return syncMailboxes(event, smallBatches(w));
};

let sent = 0;
const deliver = (w: World, path: string, ageMs: number, subject = "test") => {
	sent += 1;
	return w.imap.deliver(path, mail(`<${sent}@example.com>`, subject), {
		internalDate: new Date(Date.now() - ageMs),
	});
};

const deliverOld = (w: World, path: string, count: number) => {
	for (let n = 0; n < count; n++) deliver(w, path, 300 * DAY_MS);
};

const withoutText = async (w: World, { mailboxId }: MailboxItem) =>
	(await w.client.message.listAllByMailbox(mailboxId))
		.filter(({ bodyStorageKey }) => !bodyStorageKey)
		.map(({ uid }) => uid);

const uidsOf = (job: SyncMessageBodyEvent) =>
	job.messages?.map(({ uid }) => uid);

const clock = (t: TestContext) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	return (ms: number) => t.mock.timers.tick(ms);
};

const fileInto = (w: World, subject: string, destination: MailboxItem) =>
	w.client.filter.create({
		accountConfigId: w.account.accountConfigId,
		name: "files it",
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: [{ field: FilterClauseField.Subject, value: subject }],
		}),
		scope: FilterScope.Standing,
		actionMailboxId: destination.mailboxId,
	});

describe("the texts of a folder that is read for the first time", () => {
	it("wait in one job, however many mails it holds, and new mail gets its own", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		deliverOld(w, "INBOX", 9);
		const today = deliver(w, "INBOX", HOUR_MS);
		await listOnce(w, inbox.mailboxId);
		const arrived = deliver(w, "INBOX", 0);
		await listAll(w, inbox.mailboxId);

		assert.deepEqual(
			textJobs(w)
				.filter(({ isOldMail }) => !isOldMail)
				.map(uidsOf),
			[[today], [arrived]],
		);
		assert.equal(jobsForOldMail(w).length, 1);
		assert.equal((await withoutText(w, inbox)).length, 11);

		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("come after the filters of a mail that arrives meanwhile", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const receipts = await w.folder("Receipts");
		await fileInto(w, "Invoice", receipts);
		deliverOld(w, "INBOX", 9);
		await listAll(w, inbox.mailboxId);
		const uid = deliver(w, "INBOX", -1000, "Invoice");
		await listOnce(w, inbox.mailboxId);
		const [row] = await w.client.message.listByUids(inbox.mailboxId, [uid]);
		assert.ok(row);

		for (let job = 0; job < 2; job++) {
			const next = takeTextJob(w);
			assert.ok(next);
			await syncMessageBody(next, smallBatches(w), 1);
		}

		const [listing] = await w.threadRows(row.messageId);
		assert.equal(listing?.mailboxId, receipts.mailboxId);
		assert.equal((await withoutText(w, inbox)).length, 7);
	});

	it("all come when a mail is in more than one folder", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const archive = await w.folder("Archive");
		const both = mail("<both@example.com>");
		const internalDate = new Date(Date.now() - 300 * DAY_MS);
		for (const { fullPath, mailboxId } of [inbox, archive]) {
			deliverOld(w, fullPath, 3);
			w.imap.deliver(fullPath, both, { internalDate });
			await listAll(w, mailboxId);
		}
		assert.equal(jobsForOldMail(w).length, 1);

		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
		assert.deepEqual(await withoutText(w, archive), []);
	});

	it("leave new mail its own job when All Mail listed it first", async () => {
		const w = await store.world();
		const all = await w.folder("[Gmail]/All Mail", {
			flag: MailboxSpecialUse.All,
		});
		const inbox = await w.folder("INBOX");
		deliverOld(w, all.fullPath, 3);
		const today = mail("<today@example.com>");
		for (const { fullPath, mailboxId } of [all, inbox]) {
			w.imap.deliver(fullPath, today);
			await listAll(w, mailboxId);
		}

		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, all), []);
		assert.deepEqual(await withoutText(w, inbox), []);
	});
});

describe("which mail of a folder that was read before is new", () => {
	const readBefore = async (t: TestContext) => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await listAll(w, inbox.mailboxId);
		const tick = clock(t);
		tick(200 * DAY_MS);
		return { w, inbox, tick };
	};

	it("is all that came in while the app was closed", async (t) => {
		const { w, inbox } = await readBefore(t);
		const uids = [3, 2, 1, 0].map((days) => deliver(w, "INBOX", days * DAY_MS));
		await listAll(w, inbox.mailboxId);

		assert.deepEqual(jobsForOldMail(w), []);
		assert.deepEqual(
			textJobs(w)
				.flatMap(uidsOf)
				.sort((a = 0, b = 0) => a - b),
			uids,
		);
	});

	it("is not the old mail that another program moves into it", async (t) => {
		const { w, inbox } = await readBefore(t);
		await listAll(w, inbox.mailboxId);
		for (let n = 0; n < 5; n++) deliver(w, "INBOX", 100 * DAY_MS);
		await listAll(w, inbox.mailboxId);

		assert.equal(textJobs(w).length, 1);
		assert.equal(jobsForOldMail(w).length, 1);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("is not the mail that is listed again after the folder got new numbers", async (t) => {
		const { w, inbox } = await readBefore(t);
		await listAll(w, inbox.mailboxId);
		w.imap.renumber("INBOX", 777);
		for (let n = 0; n < 5; n++) deliver(w, "INBOX", 100 * DAY_MS);
		await listAll(w, inbox.mailboxId);

		assert.equal(textJobs(w).length, 1);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});
});

describe("new mail whose own job", () => {
	const arrival = async (t: TestContext) => {
		const tick = clock(t);
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const receipts = await w.folder("Receipts");
		await fileInto(w, "Invoice", receipts);
		tick(1000);
		const uid = deliver(w, "INBOX", 0, "Invoice");
		await listAll(w, inbox.mailboxId);
		const [row] = await w.client.message.listByUids(inbox.mailboxId, [uid]);
		assert.ok(row);
		return { w, tick, receipts, messageId: row.messageId };
	};

	it("still waits is not asked for a second time", async (t) => {
		const { w } = await arrival(t);
		await accountSync(w);
		assert.equal(textJobs(w).length, 1);
	});

	it("got lost is asked for within the day, and is still filtered", async (t) => {
		const { w, tick, receipts, messageId } = await arrival(t);
		assert.ok(takeTextJob(w));
		tick(2 * HOUR_MS);
		await accountSync(w);
		await runTextJobs(w);

		const [listing] = await w.threadRows(messageId);
		assert.equal(listing?.mailboxId, receipts.mailboxId);
	});
});

describe("text jobs of an earlier version that still wait", () => {
	it("get the new mail they hold, and leave their old mail to one job", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		deliverOld(w, "INBOX", 9);
		const today = deliver(w, "INBOX", HOUR_MS);
		await listAll(w, inbox.mailboxId);
		// The version before queued a job for every two mails, without the mark, and
		// had no job for old mail of its own.
		await w.client.mailboxLock.deleteByAccount(w.account.accountId);
		w.queue.sent.length = 0;
		const rows = await w.client.message.listAllByMailbox(inbox.mailboxId);
		const waiting = Array.from({ length: 5 }, (_, at): SyncMessageBodyEvent => {
			const batch = rows.slice(at * 2, at * 2 + 2);
			return {
				type: "SYNC_MESSAGE_BODY",
				eventId: `earlier-${at}`,
				timestamp: Date.now(),
				accountId: w.account.accountId,
				mailboxId: inbox.mailboxId,
				messageIds: batch.map(({ messageId }) => messageId),
				messages: batch.map(({ messageId, uid }) => ({ messageId, uid })),
			};
		});

		for (const job of waiting) await syncMessageBody(job, smallBatches(w), 1);
		assert.ok(!(await withoutText(w, inbox)).includes(today));
		assert.equal((await withoutText(w, inbox)).length, 9);
		assert.equal(textJobs(w).length, 1);

		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});
});

describe("the job for old mail", () => {
	const firstRead = async (count = 5) => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		deliverOld(w, "INBOX", count);
		await listAll(w, inbox.mailboxId);
		return { w, inbox };
	};

	it("goes on after a cut", async () => {
		const { w, inbox } = await firstRead();
		const job = takeTextJob(w);
		assert.ok(job);
		w.refuseSends(new Error("the process stops here"));
		await assert.rejects(syncMessageBody(job, smallBatches(w), 1));
		w.refuseSends(undefined);
		w.queue.sent.length = 0;

		await syncMessageBody(job, smallBatches(w), 2);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("is asked for again when the queue lost it", async (t) => {
		const tick = clock(t);
		const { w, inbox } = await firstRead();
		assert.ok(takeTextJob(w));

		await accountSync(w);
		assert.deepEqual(textJobs(w), []);
		tick(2 * HOUR_MS);
		await accountSync(w);
		assert.equal(textJobs(w).length, 1);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("is asked for again an hour after the mail server refused", async (t) => {
		const tick = clock(t);
		const { w, inbox } = await firstRead();
		const job = takeTextJob(w);
		assert.ok(job);
		w.imap.failNext.SELECT = new RefusedForNowError("used too much");
		w.imap.failNext.EXAMINE = new RefusedForNowError("used too much");
		await syncMessageBody(job, smallBatches(w), 1);
		w.imap.failNext.SELECT = undefined;
		w.imap.failNext.EXAMINE = undefined;

		await accountSync(w);
		assert.deepEqual(textJobs(w), []);
		tick(2 * HOUR_MS);
		await accountSync(w);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("doesn't count against new mail when the refusal comes while it reads", async (t) => {
		const tick = clock(t);
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const uids = [deliver(w, "INBOX", 0), deliver(w, "INBOX", 0)];
		await listAll(w, inbox.mailboxId);
		const job = takeTextJob(w);
		assert.ok(job);
		w.imap.failNext.BODY = new RefusedForNowError("used too much");
		await syncMessageBody(job, smallBatches(w), 1);
		assert.deepEqual(await withoutText(w, inbox), uids);
		w.queue.sent.length = 0;

		tick(2 * HOUR_MS);
		await accountSync(w);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("goes on with other folders while one waits for a change of its own", async () => {
		const { w, inbox } = await firstRead();
		const archive = await w.folder("Archive");
		deliverOld(w, "Archive", 5);
		await listAll(w, archive.mailboxId);
		const { accountId } = w.account;
		assert.equal(jobsForOldMail(w)[0]?.mailboxId, inbox.mailboxId);
		await w.client.mailbox.transition(accountId, inbox.mailboxId, {
			from: ["synced"],
			to: "pending",
		});

		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, archive), []);
		assert.equal((await withoutText(w, inbox)).length, 5);

		await w.client.mailbox.transition(accountId, inbox.mailboxId, {
			from: ["pending"],
			to: "synced",
		});
		await accountSync(w);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});

	it("leaves mail that keeps failing behind for a day, and gets the rest", async (t) => {
		const tick = clock(t);
		const { w, inbox } = await firstRead();
		const job = takeTextJob(w);
		assert.ok(job);
		const storage = {
			...w.client.storage,
			storeMessageBody: async () => {
				throw new Error("storage is away");
			},
		};
		const ctx = smallBatches(w, { ...w.client, storage });
		for (let count = 1; count <= ctx.config.attempts.body; count++) {
			await assert.rejects(syncMessageBody(job, ctx, count));
		}
		assert.deepEqual(textJobs(w), []);

		await accountSync(w);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), uidsOf(job));
		tick(DAY_MS + 1000);
		await accountSync(w);
		await runTextJobs(w);
		assert.deepEqual(await withoutText(w, inbox), []);
	});
});

describe("switching mail off during a first read", () => {
	const switchTo = (w: World, service: AccountItem["syncedServices"][number]) =>
		w.client.account.update(w.account.accountId, { syncedServices: [service] });

	const run = (w: World, job: WorkerEvent, ctx = smallBatches(w)) =>
		processEvent(job, ctx, 1);

	const firstRead = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		deliverOld(w, "INBOX", 9);
		await listOnce(w, inbox.mailboxId);
		const job = takeTextJob(w);
		assert.ok(job?.isOldMail);
		return { w, inbox, job };
	};

	const readOn = async (w: World, inbox: MailboxItem) => {
		await switchTo(w, AccountService.Mail);
		await accountSync(w);
		await listAll(w, inbox.mailboxId);
		await runTextJobs(w);
		const uids = (await w.client.message.listAllByMailbox(inbox.mailboxId)).map(
			({ uid }) => uid,
		);
		assert.equal(uids.length, 9);
		assert.deepEqual(await withoutText(w, inbox), []);
	};

	it("ends the jobs that wait without asking the mail server, and on goes on", async () => {
		const { w, inbox, job } = await firstRead();
		const waiting = w.queue.sent.splice(0).map(({ body }) => body);
		await switchTo(w, AccountService.Calendar);
		const asked = w.imap.log.length;

		for (const body of [job, ...waiting]) await run(w, body as WorkerEvent);

		assert.equal(w.imap.log.length, asked);
		assert.deepEqual(w.queued(), []);
		await readOn(w, inbox);
	});

	it("ends the job for old texts that runs, and on goes on", async () => {
		const { w, inbox, job } = await firstRead();
		w.queue.sent.length = 0;
		const missing = await withoutText(w, inbox);
		const { storage } = w.client;
		const client = {
			...w.client,
			storage: {
				...storage,
				storeMessageBody: async (
					mail: Parameters<typeof storage.storeMessageBody>[0],
				) => {
					await switchTo(w, AccountService.Calendar);
					return storage.storeMessageBody(mail);
				},
			},
		};

		await run(w, job, smallBatches(w, client));

		assert.deepEqual(await withoutText(w, inbox), missing);
		assert.deepEqual(w.queued(), []);
		await readOn(w, inbox);
	});
});
