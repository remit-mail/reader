/**
 * What a job does when the mail server refuses for now: however often that is, the
 * change waits, and it is made once when the server allows it again.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it, mock } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import type { RecordedMessage } from "@remit/data-ports/recording-queue";
import {
	ConnectionState,
	MailboxSpecialUse,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import { RefusedForNowError } from "@remit/mailbox-service";
import type { FakeImapVerb } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { WorkerEvent } from "./events.js";
import { syncMailboxes } from "./handlers/sync-mailboxes.js";
import { endLostChangesOf } from "./lost-changes.js";
import { processEvent } from "./processor.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "./test-helpers/test-world.js";

const LAST_TRY = 3;
const QUARTER_MILLIS = 15 * 60 * 1000;
/** Two hours, so longer than the scheduler leaves a change to its job. */
const REFUSALS = 8;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

afterEach(() => mock.timers.reset());

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	archive: MailboxItem;
	trash: MailboxItem;
	message: SeededMessage;
	trashed: SeededMessage[];
}

const arrange = async (): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const archive = await w.folder("Archive");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	await w.folder("Sent", { specialUse: MailboxSpecialUse.Sent });
	const message = await w.message(inbox);
	const trashed = [await w.message(trash), await w.message(trash)];
	w.queue.sent.length = 0;
	return { w, inbox, archive, trash, message, trashed };
};

interface Change {
	name: string;
	/** The command that makes the change on the server. */
	verb: FakeImapVerb;
	make: (a: Arranged) => Promise<unknown>;
	/** Whether the server and the app both have it. */
	isMade: (a: Arranged) => Promise<boolean>;
}

const changes: Change[] = [
	{
		name: "a move",
		verb: "MOVE",
		make: ({ w, message, archive }) =>
			w.client.moveMails(w.account.accountId, [message.messageId], {
				to: archive.mailboxId,
			}),
		isMade: async ({ w, message, archive }) =>
			w.imap.uids("INBOX").length === 0 &&
			w.imap.uids("Archive").length === 1 &&
			(await w.row(message.messageId))?.mailboxId === archive.mailboxId,
	},
	{
		name: "an erase",
		verb: "EXPUNGE",
		make: ({ w, message }) =>
			w.client.trash.erase(w.account.accountId, [message.messageId]),
		isMade: async ({ w, message }) =>
			w.imap.uids("INBOX").length === 0 && !(await w.row(message.messageId)),
	},
	{
		name: "Empty Trash",
		verb: "EXPUNGE",
		make: ({ w }) =>
			w.client.trash.emptyTrash(w.account.accountConfigId, w.account.accountId),
		isMade: async ({ w, trashed: [one, other] }) =>
			w.imap.uids("Trash").length === 0 &&
			!(await w.row(one.messageId)) &&
			!(await w.row(other.messageId)),
	},
	{
		name: "a read mark",
		verb: "STORE",
		make: ({ w, message }) =>
			w.client.flagQueue.updateFlags(
				w.account.accountConfigId,
				message.messageId,
				w.account.accountId,
				{ isRead: true },
			),
		isMade: async ({ w }) =>
			w.imap.messages("INBOX")[0].flags.includes("\\Seen") &&
			(await w.client.flagPush.listByAccountId(w.account.accountId)).length ===
				0,
	},
	{
		name: "a new folder name",
		verb: "RENAME",
		make: ({ w, archive }) =>
			w.client.mailboxQueue.renameMailbox(
				archive.mailboxId,
				"Projects",
				w.account.accountId,
			),
		isMade: async ({ w }) => w.imap.hasFolder("Projects"),
	},
	{
		name: "the copy of a sent mail",
		verb: "APPEND",
		make: async ({ w }) => {
			const { accountConfigId, accountId } = w.account;
			const { outbox } = await w.draft();
			const { outboxMessageId } = outbox;
			await w.client.outboxQueue.send(accountConfigId, outboxMessageId);
			await w.client.outboxMessage.update(accountConfigId, outboxMessageId, {
				status: OutboxMessageStatus.sent,
				sentAt: Date.now(),
			});
			await w.queue.send({
				body: { type: "APPEND_SENT_MESSAGE", accountId, outboxMessageId },
			});
		},
		isMade: async ({ w }) => w.imap.messages("Sent").length === 1,
	},
	{
		name: "the text of an old mail",
		verb: "BODY",
		make: ({ w, inbox, message: { messageId, uid } }) =>
			w.queue.send({
				body: {
					type: "SYNC_MESSAGE_BODY",
					accountId: w.account.accountId,
					mailboxId: inbox.mailboxId,
					messageIds: [messageId],
					messages: [{ messageId, uid }],
				},
			}),
		isMade: async ({ w, message }) =>
			(await w.row(message.messageId))?.bodyStorageKey !== undefined,
	},
];

/** The jobs that wait, without the rounds that read a folder again. */
const takeJobs = (w: World): WorkerEvent[] => {
	const isRound = ({ body }: RecordedMessage) => body.type === "SYNC_MESSAGES";
	const jobs = w.queue.sent.filter((message) => !isRound(message));
	w.queue.sent.splice(0, Infinity, ...w.queue.sent.filter(isRound));
	return jobs.map(({ body }) => body as unknown as WorkerEvent);
};

const refusal = () => new RefusedForNowError("used too much");

describe("a job that the mail server refuses for now", () => {
	for (const { name, verb, make, isMade } of changes) {
		for (const at of ["login", verb]) {
			it(`keeps ${name} for as long as that takes, and makes it once (${at})`, async () => {
				const a = await arrange();
				const { w } = a;
				mock.timers.enable({ apis: ["Date"], now: Date.now() });
				await make(a);
				const first = takeJobs(w).at(-1);
				assert.ok(first);

				const run = (event: WorkerEvent, isRefused: boolean) => {
					if (isRefused && at !== "login") w.imap.failNext[verb] = refusal();
					const refusing = {
						getConnection: async () => {
							throw refusal();
						},
						disconnect: async () => {},
					};
					const pool = w.connectVia(() =>
						isRefused && at === "login" ? refusing : w.scope(),
					);
					const ctx = w.ctx({ pool });
					return processEvent(event, ctx, LAST_TRY, async () => LAST_TRY);
				};
				let job = first;
				for (let count = 0; count < REFUSALS; count++) {
					await run(job, true);
					mock.timers.tick(QUARTER_MILLIS);
					await endLostChangesOf(
						{ client: w.client, queue: w.queue.fifo },
						w.account,
						Date.now(),
					);
					const next = takeJobs(w);
					assert.equal(next.length, 1);
					job = next[0];
				}

				// The server takes commands again, and the first round comes before the job.
				await syncMailboxes(
					{
						type: "SYNC_MAILBOXES",
						explicitRequest: true,
						eventId: "round",
						timestamp: Date.now(),
						accountId: w.account.accountId,
					},
					w.ctx(),
				);
				await w.syncQueued();
				assert.equal(await isMade(a), false);
				assert.equal(await w.undoneAt(), undefined);
				const account = await w.client.account.get(w.account.accountId);
				assert.equal(account.connectionState, ConnectionState.Authenticated);

				await run(job, false);

				assert.equal(await isMade(a), true);
				assert.equal(await w.undoneAt(), undefined);
			});
		}
	}

	it("leaves mail alone that came to Trash after a refused Empty Trash", async () => {
		const { w } = await arrange();
		const { accountConfigId, accountId } = w.account;
		await w.client.trash.emptyTrash(accountConfigId, accountId);
		const [job] = takeJobs(w);
		w.imap.failNext.EXPUNGE = refusal();
		await processEvent(job, w.ctx(), 1, async () => LAST_TRY);
		const later = w.imap.deliver("Trash", mail("<later@example.com>"));
		await w.syncQueued();

		const [again] = takeJobs(w);
		await processEvent(again, w.ctx(), 1, async () => LAST_TRY);
		assert.deepEqual(w.imap.uids("Trash"), [later]);
	});

	it("lists mail again when the try after a refused erase fails for another reason", async () => {
		const { w, message } = await arrange();
		await w.client.trash.erase(w.account.accountId, [message.messageId]);
		const [job] = takeJobs(w);
		w.imap.failNext.SELECT = refusal();
		await processEvent(job, w.ctx(), LAST_TRY, async () => LAST_TRY);
		assert.equal(await w.undoneAt(), undefined);

		const [again] = takeJobs(w);
		w.imap.failNext.SELECT = new Error("Connection reset");
		await processEvent(again, w.ctx(), LAST_TRY, async () => LAST_TRY);
		const [listing] = await w.threadRows(message.messageId);
		assert.equal(listing.isDeleted, false);
		assert.deepEqual(w.imap.uids("INBOX"), [message.uid]);
		assert.ok(await w.undoneAt());
	});

	it("leaves a sync to the scheduler, which asks for it again", async () => {
		const { w, inbox } = await arrange();
		w.imap.failNext.EXAMINE = refusal();
		w.imap.failNext.SELECT = refusal();

		await assert.rejects(
			processEvent(
				{
					type: "SYNC_MESSAGES",
					eventId: "round",
					timestamp: Date.now(),
					accountId: w.account.accountId,
					mailboxId: inbox.mailboxId,
				},
				w.ctx(),
				LAST_TRY,
				async () => LAST_TRY,
			),
			RefusedForNowError,
		);
		assert.deepEqual(w.queued(), []);
	});
});
