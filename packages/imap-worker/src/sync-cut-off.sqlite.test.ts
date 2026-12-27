import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MailboxSpecialUse } from "@remit/domain-enums";
import { syncMessages } from "./handlers/sync-messages.js";
import {
	capturingLogger,
	mail,
	openStore,
	type World,
} from "./test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

class Killed extends Error {}

/** Kills the round once `steps` calls to a repository, the mail server or the queue have finished. */
const cutAfter = (steps: number) => {
	let done = 0;
	let killed = false;
	const step = <T extends object>(port: T): T =>
		new Proxy(port, {
			get: (target, key) => {
				const member = Reflect.get(target, key);
				if (typeof member !== "function") return member;
				return (...args: unknown[]) => {
					if (done >= steps) {
						killed = true;
						throw new Killed("the process was killed");
					}
					const result = Reflect.apply(member, target, args);
					if (!(result instanceof Promise)) return result;
					return result.finally(() => {
						done += 1;
					});
				};
			},
		});
	return { step, wasKilled: () => killed };
};

/** One round cut off after `steps` steps. Resolves `false` when it got to its end. */
const round = (w: World, mailboxId: string, steps: number) => {
	const cut = cutAfter(steps);
	const ctx = w.ctx({ log: capturingLogger([]) });
	const { client } = ctx;
	const ports = Object.fromEntries(
		(
			[
				"account",
				"mailbox",
				"message",
				"envelope",
				"address",
				"threadMessage",
				"mailboxSpecialUse",
				"quarantine",
				"syncWarning",
				"flagPush",
				"messageFlag",
			] as const
		).map((name) => [name, cut.step(client[name])]),
	);
	return syncMessages(
		{
			type: "SYNC_MESSAGES",
			eventId: `cut-${steps}`,
			timestamp: Date.now(),
			accountId: w.account.accountId,
			mailboxId,
		},
		{
			...ctx,
			client: { ...client, ...ports },
			queues: {
				...ctx.queues,
				body: cut.step(ctx.queues.body),
				messages: cut.step(ctx.queues.messages),
			},
			pool: w.connectVia(() => {
				const scope = w.scope();
				return {
					...scope,
					getConnection: async () => cut.step(await scope.getConnection()),
				};
			}),
		},
	).then(cut.wasKilled, (error: unknown) => {
		if (error instanceof Killed) return true;
		throw error;
	});
};

const isBodyJob = (job: Record<string, unknown>) =>
	job.type === "SYNC_MESSAGE_BODY";

const bodyJobsFor = (w: World, mailboxId: string) =>
	w.queued().filter((job) => isBodyJob(job) && job.mailboxId === mailboxId);

/** The mails the server holds in the folder that are not listed with a body job. */
const lostUids = async (w: World, mailboxId: string): Promise<number[]> => {
	const queued = new Set(
		bodyJobsFor(w, mailboxId).flatMap((job) => job.messageIds as string[]),
	);
	const { fullPath } = await w.client.mailbox.get(
		w.account.accountId,
		mailboxId,
	);
	const listed = new Set(
		(await w.client.message.listAllByMailbox(mailboxId))
			.filter((row) => queued.has(row.messageId))
			.map((row) => row.uid),
	);
	return w.imap.uids(fullPath).filter((uid) => !listed.has(uid));
};

const rounds: Record<string, (w: World) => Promise<string>> = {
	"listing the folder": async (w) => {
		const { mailboxId } = await w.folder("INBOX");
		w.imap.deliver("INBOX", mail("<a@example.com>"));
		w.imap.deliver("INBOX", mail("<b@example.com>"));
		return mailboxId;
	},
	"asking the server what changed": async (w) => {
		const inbox = await w.folder("INBOX");
		await w.message(inbox);
		await w.sync(inbox.mailboxId);
		w.imap.deliver("INBOX", mail("<a@example.com>"));
		w.imap.deliver("INBOX", mail("<b@example.com>"));
		return inbox.mailboxId;
	},
	"rebuilding after a UIDVALIDITY change": async (w) => {
		const inbox = await w.folder("INBOX");
		await w.message(inbox);
		await w.sync(inbox.mailboxId);
		w.imap.deliver("INBOX", mail("<a@example.com>"));
		w.imap.deliver("INBOX", mail("<b@example.com>"));
		w.imap.renumber("INBOX", 777);
		await w.sync(inbox.mailboxId);
		return inbox.mailboxId;
	},
	"a mail that was archived and has no row": async (w) => {
		const inbox = await w.folder("INBOX");
		const all = await w.folder("[Gmail]/All Mail", {
			flag: MailboxSpecialUse.All,
		});
		const { messageId, uid } = await w.message(inbox, {
			messageIdHeader: "<a@example.com>",
		});
		w.imap.deliver(all.fullPath, mail("<a@example.com>"));
		await w.sync(all.mailboxId);
		await w.sync(all.mailboxId);
		assert.deepEqual(
			await w.client.message.listAllByMailbox(all.mailboxId),
			[],
		);
		w.imap.expunge("INBOX", uid);
		await w.client.message.delete(messageId, "MayReturn");
		w.queue.sent.length = 0;
		w.imap.store(all.fullPath, w.imap.uids(all.fullPath), ["\\Seen"]);
		return all.mailboxId;
	},
};

describe("a folder job cut off after any step", () => {
	for (const [name, arrange] of Object.entries(rounds)) {
		it(`queues every body in the end, ${name}`, async () => {
			const lost: number[] = [];
			for (let steps = 0; ; steps += 1) {
				const w = await store.world();
				const mailboxId = await arrange(w);
				const cut = await round(w, mailboxId, steps);
				for (let next = 0; next < 4; next += 1) await w.sync(mailboxId);
				if ((await lostUids(w, mailboxId)).length > 0) lost.push(steps);
				if (!cut) break;
			}
			assert.deepEqual(lost, []);
		});

		it(`queues every body when the queue refused the first try, ${name}`, async () => {
			const w = await store.world();
			const mailboxId = await arrange(w);
			let refused = 0;
			const refusal = new Error("the queue refused the job");
			w.queue.answer(async () => {
				const job = w.queued().at(-1);
				if (refused > 0 || !job || !isBodyJob(job)) return;
				refused += 1;
				w.queue.sent.pop();
				throw refusal;
			});
			for (let next = 0; next < 4; next += 1) {
				await w.sync(mailboxId).catch((error: unknown) => {
					if (error !== refusal) throw error;
				});
			}
			assert.equal(refused, 1);
			assert.deepEqual(await lostUids(w, mailboxId), []);
		});
	}
});

it("leaves the cursor alone when another round took the folder while it waited for the queue", async () => {
	const w = await store.world();
	const { mailboxId } = await w.folder("INBOX");
	w.imap.deliver("INBOX", mail("<a@example.com>"));
	const { accountId } = w.account;
	const lock = w.client.mailboxLock;
	w.queue.answer(async () => {
		const held = await lock.get(accountId, mailboxId, "SYNC_MESSAGES");
		assert.ok(held);
		await lock.releaseLock(accountId, mailboxId, "SYNC_MESSAGES", held.lockId);
		await lock.tryAcquireLock(
			mailboxId,
			"SYNC_MESSAGES",
			accountId,
			"successor",
			60,
		);
	});

	await w.sync(mailboxId);

	assert.equal(bodyJobsFor(w, mailboxId).length, 1);
	const { highWaterMarkUid } = await w.client.mailbox.get(accountId, mailboxId);
	assert.equal(highWaterMarkUid, 0);
});

/**
 * A folder with a mail that sync cannot place, because the folder its row stands
 * in does not open, and an ordinary new mail above it.
 */
const heldFolder = async (
	w: World,
	phase: "Listing" | "Changes",
	condstore: boolean,
) => {
	w.imap.condstore = condstore;
	const { mailboxId } = await w.folder("INBOX");
	const work = await w.folder("Work");
	await w.message(work, { messageIdHeader: "<held@example.com>" });
	if (phase === "Changes") {
		w.imap.deliver("INBOX", mail("<first@example.com>"));
		await w.sync(mailboxId);
		await w.sync(mailboxId);
	}
	w.imap.removeFolder("Work");
	w.imap.deliver("INBOX", mail("<held@example.com>"));
	w.imap.deliver("INBOX", mail("<a@example.com>"));
	return mailboxId;
};

/** How many body jobs these rounds queued. */
const bodyJobs = async (w: World, mailboxId: string, rounds: number) => {
	const before = bodyJobsFor(w, mailboxId).length;
	for (let next = 0; next < rounds; next += 1) await w.sync(mailboxId);
	return bodyJobsFor(w, mailboxId).length - before;
};

describe("a folder whose cursor is held by one mail", () => {
	for (const { phase, condstore } of [
		{ phase: "Listing", condstore: true },
		{ phase: "Changes", condstore: true },
		{ phase: "Listing", condstore: false },
		{ phase: "Changes", condstore: false },
	] as const) {
		const when = `while ${phase}, ${condstore ? "with" : "without"} CONDSTORE`;

		it(`queues the body of another mail once, ${when}`, async () => {
			const w = await store.world();
			const mailboxId = await heldFolder(w, phase, condstore);
			assert.equal(await bodyJobs(w, mailboxId, 4), 1);
		});

		it(`queues a body that a cut left out in the next round and once more when the hold ends, ${when}`, async () => {
			const w = await store.world();
			const mailboxId = await heldFolder(w, phase, condstore);
			w.refuseSends(new Error("the queue refused the job"));
			await assert.rejects(w.sync(mailboxId));
			w.refuseSends(undefined);
			w.queue.sent.pop();

			assert.equal(await bodyJobs(w, mailboxId, 1), 1);
			assert.equal(await bodyJobs(w, mailboxId, 3), 0);
			w.imap.addFolder("Work", { uidValidity: 1 });
			await bodyJobs(w, mailboxId, 1);
			assert.deepEqual(await lostUids(w, mailboxId), []);
			assert.equal(await bodyJobs(w, mailboxId, 3), 0);
		});
	}

	for (const condstore of [true, false]) {
		it(`queues the body of a mail whose save broke off halfway in the next round, ${condstore ? "with" : "without"} CONDSTORE`, async () => {
			const w = await store.world();
			const mailboxId = await heldFolder(w, "Changes", condstore);
			const { threadMessage } = w.client;
			const { create } = threadMessage;
			threadMessage.create = async () => {
				threadMessage.create = create;
				throw new Error("the listing could not be written");
			};
			assert.equal(await bodyJobs(w, mailboxId, 1), 0);
			assert.equal(threadMessage.create, create);

			assert.equal(await bodyJobs(w, mailboxId, 1), 1);
			assert.equal(await bodyJobs(w, mailboxId, 3), 0);
		});
	}

	it("queues the body that a cut left out of a mail another program moved here in the next round", async () => {
		const w = await store.world();
		const other = await w.folder("Other");
		const moved = await w.message(other, {
			messageIdHeader: "<moved@example.com>",
		});
		const mailboxId = await heldFolder(w, "Changes", false);
		await w.sync(mailboxId);
		w.imap.expunge("Other", moved.uid);
		w.imap.deliver("INBOX", mail("<moved@example.com>"));
		w.refuseSends(new Error("the queue refused the job"));
		await assert.rejects(w.sync(mailboxId));
		w.refuseSends(undefined);
		w.queue.sent.pop();
		assert.equal((await w.row(moved.messageId))?.mailboxId, mailboxId);

		assert.equal(await bodyJobs(w, mailboxId, 1), 1);
		assert.equal(await bodyJobs(w, mailboxId, 3), 0);
	});
});

for (const condstore of [true, false]) {
	it(`lists more than one batch of new mail that arrives while a folder is still listed, ${condstore ? "with" : "without"} CONDSTORE`, async () => {
		const w = await store.world();
		w.imap.condstore = condstore;
		const { mailboxId } = await w.folder("INBOX");
		const deliver = (count: number) => {
			for (let n = 0; n < count; n += 1) {
				w.imap.deliver(
					"INBOX",
					mail(`<${w.imap.uids("INBOX").length}@example.com>`),
				);
			}
		};
		const ctx = w.ctx({ log: capturingLogger([]) });
		const small = { ...ctx, config: { ...ctx.config, headerBatchSize: 2 } };
		const next = (eventId: string) =>
			syncMessages(
				{
					type: "SYNC_MESSAGES",
					eventId,
					timestamp: Date.now(),
					accountId: w.account.accountId,
					mailboxId,
				},
				small,
			);
		deliver(3);
		await next("first");
		deliver(5);
		for (let n = 0; n < 6; n += 1) await next(`next-${n}`);

		const rows = await w.client.message.listAllByMailbox(mailboxId);
		assert.deepEqual(
			rows.map((row) => row.uid).sort((a, b) => a - b),
			w.imap.uids("INBOX"),
		);
	});
}
