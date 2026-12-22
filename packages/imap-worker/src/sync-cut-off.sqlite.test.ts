import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { syncMessageBody } from "./handlers/sync-message-body.js";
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

/** Kills the round once `steps` calls to a repository, the mail server or the queue have finished. */
const cutAfter = (steps: number) => {
	let done = 0;
	const step = <T extends object>(port: T): T =>
		new Proxy(port, {
			get: (target, key) => {
				const member = Reflect.get(target, key);
				if (typeof member !== "function") return member;
				return (...args: unknown[]) => {
					if (done >= steps) throw new Error("the process was killed");
					const result = Reflect.apply(member, target, args);
					if (!(result instanceof Promise)) return result;
					return result.finally(() => {
						done += 1;
					});
				};
			},
		});
	return { step, reached: () => done >= steps };
};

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
	).then(
		() => cut.reached(),
		() => true,
	);
};

/** Message rows of the folder that no body job was queued for. */
const withoutBodyJob = async (w: World, mailboxId: string) => {
	const queued = new Set(
		w
			.queued()
			.filter((job) => job.type === "SYNC_MESSAGE_BODY")
			.flatMap((job) => job.messageIds as string[]),
	);
	return (await w.client.message.listAllByMailbox(mailboxId)).filter(
		(row) => !queued.has(row.messageId),
	);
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
	"a mail archived before its body job ran": async (w) => {
		const inbox = await w.folder("INBOX");
		const all = await w.folder("[Gmail]/All Mail");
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
		const ctx = w.ctx({ log: capturingLogger([]) });
		await syncMessageBody(
			{
				type: "SYNC_MESSAGE_BODY",
				eventId: "archived",
				timestamp: Date.now(),
				accountId: w.account.accountId,
				mailboxId: inbox.mailboxId,
				messageIds: [messageId],
			},
			ctx,
			ctx.config.attempts.body,
		);
		assert.equal(await w.row(messageId), undefined);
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
				if ((await withoutBodyJob(w, mailboxId)).length > 0) lost.push(steps);
				if (!cut) break;
			}
			assert.deepEqual(lost, []);
		});

		it(`queues every body when the queue refused the first try, ${name}`, async () => {
			const w = await store.world();
			const mailboxId = await arrange(w);
			let refused = 0;
			w.queue.answer(async () => {
				if (refused > 0 || w.queued().at(-1)?.type !== "SYNC_MESSAGE_BODY") {
					return;
				}
				refused += 1;
				w.queue.sent.pop();
				throw new Error("the queue refused the job");
			});
			for (let next = 0; next < 4; next += 1) {
				await w.sync(mailboxId).catch(() => {});
			}
			assert.equal(refused, 1);
			assert.deepEqual(await withoutBodyJob(w, mailboxId), []);
		});
	}
});

/**
 * A folder with a mail that sync cannot place, because the folder its row stands
 * in does not open, and an ordinary new mail above it.
 */
const heldFolder = async (w: World, phase: "Listing" | "Changes") => {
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

const bodyJobs = async (w: World, mailboxId: string, rounds: number) => {
	const before = w.queued().length;
	for (let next = 0; next < rounds; next += 1) await w.sync(mailboxId);
	return w
		.queued()
		.slice(before)
		.filter((job) => job.type === "SYNC_MESSAGE_BODY").length;
};

describe("a folder whose cursor is held by one mail", () => {
	for (const phase of ["Listing", "Changes"] as const) {
		it(`queues the body of another mail once, while ${phase}`, async () => {
			const w = await store.world();
			const mailboxId = await heldFolder(w, phase);
			assert.equal(await bodyJobs(w, mailboxId, 4), 1);
		});

		it(`queues a body that a cut left out once the hold ends, while ${phase}`, async () => {
			const w = await store.world();
			const mailboxId = await heldFolder(w, phase);
			w.refuseSends(new Error("the queue refused the job"));
			await assert.rejects(w.sync(mailboxId));
			w.refuseSends(undefined);
			w.queue.sent.pop();

			assert.equal(await bodyJobs(w, mailboxId, 3), 0);
			w.imap.addFolder("Work", { uidValidity: 1 });
			await bodyJobs(w, mailboxId, 1);
			assert.deepEqual(await withoutBodyJob(w, mailboxId), []);
			assert.equal(await bodyJobs(w, mailboxId, 3), 0);
		});
	}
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
