/**
 * What a job does when the mail server refuses for now: however often that is, the
 * change waits, and it is made once when the server allows it again.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it, mock } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	ConnectionState,
	MailboxSpecialUse,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import {
	PlacementMoveService,
	RefusedForNowError,
} from "@remit/mailbox-service";
import type { FakeImapVerb } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { TriedBefore, WorkerEvent } from "./events.js";
import { processEvent } from "./processor.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
} from "./scheduler/stranded-placement-redrive.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "./test-helpers/test-world.js";

const LAST_TRY = 3;
const WAIT_MILLIS = (STRANDED_PLACEMENT_AFTER_MILLIS * 3) / 4;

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
	trashed: SeededMessage;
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
	const trashed = await w.message(trash);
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
		make: ({ w, message, archive, inbox }) =>
			w.client.messageMove.moveMessage(
				w.account.accountConfigId,
				message.messageId,
				archive.mailboxId,
				w.account.accountId,
				inbox.mailboxId,
			),
		isMade: async ({ w, message, archive }) =>
			w.imap.uids("INBOX").length === 0 &&
			w.imap.uids("Archive").length === 1 &&
			(await w.row(message.messageId))?.mailboxId === archive.mailboxId,
	},
	{
		name: "a move by a filter",
		verb: "MOVE",
		make: ({ w, message, archive, inbox }) =>
			new PlacementMoveService({
				messageService: w.client.message,
				markerService: w.client.placementMove,
				addressService: w.client.address,
				mailboxSpecialUseService: w.client.mailboxSpecialUse,
				mailboxService: w.client.mailbox,
				queue: w.client.queues.messageManagement,
			}).moveMessage(
				w.account.accountConfigId,
				message.messageId,
				archive.mailboxId,
				w.account.accountId,
				inbox.mailboxId,
			),
		isMade: async ({ w, message, archive }) =>
			w.imap.uids("INBOX").length === 0 &&
			w.imap.uids("Archive").length === 1 &&
			(await w.row(message.messageId))?.mailboxId === archive.mailboxId,
	},
	{
		name: "a delete",
		verb: "EXPUNGE",
		make: ({ w, message }) =>
			w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				message.messageId,
				w.account.accountId,
				{ permanent: true },
			),
		isMade: async ({ w, message }) =>
			w.imap.uids("INBOX").length === 0 && !(await w.row(message.messageId)),
	},
	{
		name: "Empty Trash",
		verb: "EXPUNGE",
		make: ({ w }) =>
			w.client.messageMove.emptyTrash(
				w.account.accountConfigId,
				w.account.accountId,
			),
		isMade: async ({ w, trashed }) =>
			w.imap.uids("Trash").length === 0 && !(await w.row(trashed.messageId)),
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

type Job = WorkerEvent & TriedBefore;

const refusal = () => new RefusedForNowError("used too much");

describe("a job that the mail server refuses for now", () => {
	for (const { name, verb, make, isMade } of changes) {
		for (const at of ["login", verb]) {
			it(`keeps ${name} on its last try, and makes it once later (${at})`, async () => {
				const a = await arrange();
				const { w } = a;
				mock.timers.enable({ apis: ["Date"], now: Date.now() });
				await make(a);
				const job = w.queued().at(-1) as unknown as Job;
				const later = recordingQueue();
				const queues = {
					...w.queues,
					bodyLater: later,
					messageManagementLater: later,
				};
				const run = (event: Job, isRefused: boolean) => {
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
					const ctx = w.ctx({ queues, pool });
					return processEvent(event, ctx, LAST_TRY, async () => LAST_TRY);
				};

				await run(job, true);
				const again = later.sent[0]?.body as unknown as Job;
				assert.deepEqual(again, { ...job, triedBefore: true });
				mock.timers.tick(WAIT_MILLIS);
				await run(again, true);
				mock.timers.tick(WAIT_MILLIS);

				assert.equal(later.sent.length, 2);
				assert.equal(await isMade(a), false);
				assert.equal(await w.undoneAt(), undefined);
				const account = await w.client.account.get(w.account.accountId);
				assert.equal(account.connectionState, ConnectionState.Authenticated);
				const stranded: unknown[] = [];
				await redriveStrandedPlacements(
					{
						client: w.client,
						emit: async (event) => {
							stranded.push(event);
						},
						log: w.log,
					},
					w.account,
					Date.now(),
				);
				assert.deepEqual(stranded, []);

				await run(again, false);

				assert.equal(await isMade(a), true);
				assert.equal(later.sent.length, 2);
			});
		}
	}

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
