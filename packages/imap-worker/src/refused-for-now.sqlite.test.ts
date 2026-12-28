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
	MessageStatus,
	MessageSyncStatus,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import {
	PlacementMoveService,
	RefusedForNowError,
} from "@remit/mailbox-service";
import type { FakeImapVerb } from "@remit/mailbox-service/test-helpers/fake-imap";
import { emitFrom } from "./emit.js";
import type { TriedBefore, WorkerEvent } from "./events.js";
import { syncMailboxes } from "./handlers/sync-mailboxes.js";
import { processEvent } from "./processor.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
} from "./scheduler/stranded-placement-redrive.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "./test-helpers/test-world.js";

const LAST_TRY = 3;
const DAY_MILLIS = 24 * 60 * 60 * 1000;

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

/** The jobs that wait, without the rounds that read a folder again. */
const takeJobs = (w: World): Job[] => {
	const isRound = ({ body }: RecordedMessage) => body.type === "SYNC_MESSAGES";
	const jobs = w.queue.sent.filter((message) => !isRound(message));
	w.queue.sent.splice(0, Infinity, ...w.queue.sent.filter(isRound));
	return jobs.map(({ body }) => body as unknown as Job);
};

const refusal = () => new RefusedForNowError("used too much");

describe("a job that the mail server refuses for now", () => {
	for (const { name, verb, make, isMade } of changes) {
		for (const at of ["login", verb]) {
			it(`keeps ${name} on its last try, and makes it once later (${at})`, async () => {
				const a = await arrange();
				const { w } = a;
				mock.timers.enable({ apis: ["Date"], now: Date.now() });
				await make(a);
				const first = takeJobs(w).at(-1);
				assert.ok(first);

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
					const ctx = w.ctx({ pool });
					return processEvent(event, ctx, LAST_TRY, async () => LAST_TRY);
				};
				/** Every job there is once the wait is over, from the queue and the scheduler. */
				const nextJobs = async (waitMillis: number): Promise<Job[]> => {
					mock.timers.tick(waitMillis);
					await redriveStrandedPlacements(
						{ client: w.client, emit: emitFrom(w.ctx()), log: w.log },
						w.account,
						Date.now(),
					);
					return takeJobs(w);
				};

				await run(first, true);
				const second = await nextJobs(STRANDED_PLACEMENT_AFTER_MILLIS + 1);
				assert.equal(second.length, 1);
				assert.equal(second[0].triedBefore, true);
				await run(second[0], true);
				const third = await nextJobs(DAY_MILLIS);
				assert.equal(third.length, 1);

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

				await run(third[0], false);

				assert.equal(await isMade(a), true);
				assert.equal(await w.undoneAt(), undefined);
			});
		}
	}

	it("leaves mail alone that came to Trash after a refused Empty Trash", async () => {
		const { w, trashed } = await arrange();
		await w.client.messageMove.emptyTrash(
			w.account.accountConfigId,
			w.account.accountId,
		);
		const [job] = takeJobs(w);
		w.imap.failNext.EXPUNGE = refusal();
		await processEvent(job, w.ctx(), 1, async () => LAST_TRY);
		const later = w.imap.deliver("Trash", mail("<later@example.com>"));

		mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + STRANDED_PLACEMENT_AFTER_MILLIS + 1,
		});
		await redriveStrandedPlacements(
			{ client: w.client, emit: emitFrom(w.ctx()), log: w.log },
			w.account,
			Date.now(),
		);
		for (const again of takeJobs(w)) {
			await processEvent(again, w.ctx(), 1, async () => LAST_TRY);
		}

		assert.deepEqual(w.imap.uids("Trash"), [later]);
		assert.equal(await w.row(trashed.messageId), undefined);
	});

	it("gives Trash back when the try after a refused Empty Trash fails for another reason", async () => {
		const { w, trashed } = await arrange();
		await w.client.messageMove.emptyTrash(
			w.account.accountConfigId,
			w.account.accountId,
		);
		const [job] = takeJobs(w);
		w.imap.failNext.SELECT = refusal();
		await processEvent(job, w.ctx(), 1, async () => LAST_TRY);
		mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const nextJobs = async () => {
			mock.timers.tick(STRANDED_PLACEMENT_AFTER_MILLIS + 1);
			await redriveStrandedPlacements(
				{ client: w.client, emit: emitFrom(w.ctx()), log: w.log },
				w.account,
				Date.now(),
			);
			return takeJobs(w);
		};

		const [again] = await nextJobs();
		assert.equal(again.type, "EMPTY_TRASH");
		w.imap.failNext.SELECT = new Error("Connection reset");
		await assert.rejects(
			processEvent(again, w.ctx(), LAST_TRY, async () => LAST_TRY),
			/Connection reset/,
		);
		for (const giveBack of await nextJobs()) {
			await processEvent(giveBack, w.ctx(), 1, async () => LAST_TRY);
		}

		const row = await w.row(trashed.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.deepEqual(w.imap.uids("Trash"), [trashed.uid]);
		assert.ok(await w.undoneAt());
	});

	it("sends a move again as one that may have reached the server", async () => {
		const { w, message, archive, inbox } = await arrange();
		await w.client.messageMove.moveMessage(
			w.account.accountConfigId,
			message.messageId,
			archive.mailboxId,
			w.account.accountId,
			inbox.mailboxId,
		);
		const [job] = takeJobs(w);
		w.imap.failNext.MOVE = refusal();
		await processEvent(job, w.ctx(), 1, async () => LAST_TRY);
		// The move had landed, and then the folder got new numbers.
		w.imap.deliver("Archive", mail(message.messageIdHeader));
		w.imap.expunge("INBOX", message.uid);
		w.imap.setUidValidity("INBOX", 99);

		mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + STRANDED_PLACEMENT_AFTER_MILLIS + 1,
		});
		await redriveStrandedPlacements(
			{ client: w.client, emit: emitFrom(w.ctx()), log: w.log },
			w.account,
			Date.now(),
		);
		const [again] = takeJobs(w);
		await processEvent(again, w.ctx(), 1, async () => LAST_TRY);

		// `synced` would say that the server never heard of the move.
		assert.equal(
			(await w.row(message.messageId))?.syncStatus,
			MessageSyncStatus.failed,
		);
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
