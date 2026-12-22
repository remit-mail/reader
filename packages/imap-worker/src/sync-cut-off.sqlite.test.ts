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
	}
});

it("queues a waiting body once while another mail holds the cursor", async () => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const work = await w.folder("Work");
	await w.message(inbox);
	await w.sync(inbox.mailboxId);
	await w.message(work, { messageIdHeader: "<held@example.com>" });
	w.imap.removeFolder("Work");
	w.imap.deliver("INBOX", mail("<held@example.com>"));
	w.imap.deliver("INBOX", mail("<a@example.com>"));
	w.queue.sent.length = 0;

	for (let round = 0; round < 3; round += 1) await w.sync(inbox.mailboxId);

	assert.equal(w.queued().length, 1);
});
