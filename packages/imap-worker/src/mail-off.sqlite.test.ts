import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import { handlers } from "@remit/backend/handlers";
import {
	filterRuleFromClauses,
	type IMessageRepository,
	type MailboxItem,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	AccountService,
	ConnectionState,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	MailboxCursorState,
	MailboxSpecialUse,
	OutboxMessageStatus,
	SyncPhase,
} from "@remit/domain-enums";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import { MailConnectionError } from "@remit/mailbox-service/types";
import type { ProcessContext } from "./context.js";
import { processEvent } from "./processor.js";
import { runSchedulerTick } from "./scheduler/run-tick.js";
import { endLostChangesOf } from "./scheduler/tick.js";
import { mail, openStore, type World } from "./test-helpers/test-world.js";

const { Mail, Calendar } = AccountService;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/** An account with an app password for its mail, and a sign-in for its calendar. */
const world = async (t: TestContext): Promise<World> => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	return store.world(undefined, {
		provider: madeUpProvider().key,
		grantedScopes: [Mail, Calendar],
	});
};

const save = (w: World, requestBody: object) =>
	handlers.AccountDetailOperations_updateAccount(
		{
			request: { params: { accountId: w.account.accountId }, requestBody },
		} as never,
		{
			client: w.client,
			identity: { accountConfigId: w.account.accountConfigId },
		} as never,
	);
const off = (w: World) => save(w, { syncedServices: [Calendar] });
const on = (w: World) => save(w, { syncedServices: [Mail, Calendar] });

const smallBatches = (
	w: World,
	overrides: Partial<ProcessContext> = {},
): ProcessContext => {
	const ctx = w.ctx(overrides);
	const config = { ...ctx.config, bodyBatchSize: 2, headerBatchSize: 3 };
	return { ...ctx, config };
};

const runAt = async (w: World, at: number, ctx = smallBatches(w)) => {
	const [{ body }] = w.queue.sent.splice(at, 1);
	await processEvent(body as never, ctx, 1, async () => 3);
	return String(body.type);
};

/** Runs the jobs that wait, and those that they ask for. Without a type it runs all. */
const runJobs = async (
	w: World,
	types?: readonly string[],
	ctx?: ProcessContext,
) => {
	const next = () =>
		w.queue.sent.findIndex(
			({ body }) => !types || types.includes(String(body.type)),
		);
	let ran = 0;
	for (let at = next(); at !== -1; at = next(), ran += 1) {
		assert.ok(ran < 300, "the jobs keep asking for each other");
		await runAt(w, at, ctx);
	}
	return ran;
};
const SYNC = ["SYNC_MAILBOXES", "SYNC_MESSAGES", "SYNC_MESSAGE_BODY"];

const tick = (w: World) =>
	runSchedulerTick({
		accountService: {
			listAllAccountsPage: async () => ({
				items: [await w.client.account.get(w.account.accountId)],
			}),
		} as never,
		mailboxService: w.client.mailbox,
		queue: w.queue.fifo as never,
		log: w.log,
		offlineIntervalMs: 12 * HOUR_MS,
		tickIntervalMs: 5 * MINUTE_MS,
		endLostChanges: (account, now) =>
			endLostChangesOf(
				{ client: w.client, queue: w.queues.mailboxes },
				account,
				now,
			),
	});

const ask = (w: World, job: Record<string, unknown>) => {
	const body = {
		eventId: `asked-${w.queue.sent.length}`,
		timestamp: Date.now(),
		accountId: w.account.accountId,
		...job,
	};
	w.queue.sent.push({ body, groupId: undefined, deduplicationId: undefined });
};

const readAll = async (w: World) => {
	ask(w, { type: "SYNC_MAILBOXES", explicitRequest: true });
	await runJobs(w);
};

let sent = 0;
const deliver = (w: World, path: string, subject = "test") => {
	sent += 1;
	return w.imap.deliver(path, mail(`<off-${sent}@example.com>`, subject), {
		internalDate: new Date(Date.now()),
	});
};

const rowsIn = async (w: World, { mailboxId }: MailboxItem) =>
	(await w.client.message.listAllByMailbox(mailboxId)).toSorted(
		(a, b) => a.uid - b.uid,
	);
const idsIn = async (w: World, folder: MailboxItem) =>
	(await rowsIn(w, folder)).map(({ messageId }) => messageId);
const folderNow = (w: World, { mailboxId }: MailboxItem) =>
	w.client.mailbox.get(w.account.accountId, mailboxId);

/** What the server heard since `from`, one word for each kind of command. */
const heard = ({ imap }: World, from: number) => [
	...new Set(imap.log.slice(from).map((line) => line.split(" ")[0] ?? "")),
];
const CHANGES = ["STORE", "MOVE", "APPEND", "EXPUNGE", "DELETE", "CREATE"];
const assertOnlyRead = (w: World, from: number) =>
	assert.deepEqual(
		heard(w, from).filter((verb) => CHANGES.includes(verb)),
		[],
	);

/** An inbox and a folder for receipts that are read, texts included. */
const arrange = async (t: TestContext, mails = 5) => {
	const w = await world(t);
	const inbox = await w.folder("INBOX");
	const receipts = await w.folder("Receipts");
	t.mock.timers.tick(MINUTE_MS);
	for (let i = 0; i < mails; i += 1) deliver(w, "INBOX");
	deliver(w, "Receipts");
	await readAll(w);
	t.mock.timers.tick(MINUTE_MS);
	return { w, inbox, receipts, asked: w.imap.log.length };
};

const refusing = (w: World) => ({
	pool: w.connectVia(() => ({
		getConnection: async () => {
			throw new MailConnectionError("auth", "Invalid credentials");
		},
		disconnect: async () => {},
	})),
});

const senderCount = async (w: World) => {
	const { accountConfigId } = w.account;
	const [sender] = await w.client.address.getAddress(accountConfigId, [
		deriveAddressId(accountConfigId, "friend@example.com"),
	]);
	return sender?.inboundCount;
};

const labelOn = async (w: World, messageId: string) => {
	const { accountConfigId } = w.account;
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Keep",
		color: "blue",
	} as never);
	await w.client.messageLabel.apply({ messageId, labelId, accountConfigId });
	return labelId;
};
const labelsOf = async (w: World, messageId: string) =>
	(await w.client.messageLabel.listByMessageId(messageId)).map(
		({ labelId }) => labelId,
	);

const fileInvoices = (w: World, { mailboxId }: MailboxItem) =>
	w.client.filter.create({
		accountConfigId: w.account.accountConfigId,
		name: "files it",
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: [{ field: FilterClauseField.Subject, value: "Invoice" }],
		}),
		scope: FilterScope.Standing,
		actionMailboxId: mailboxId,
	});

describe("mail that is switched off and on again", () => {
	it("goes from Remit alone, and comes back as the old mail that it is", async (t) => {
		const { w, inbox, receipts } = await arrange(t);
		const { accountConfigId, accountId } = w.account;
		await fileInvoices(w, receipts);
		t.mock.timers.tick(MINUTE_MS);
		// The rule files it, and the person takes it back.
		const [filedAt] = [deliver(w, "INBOX", "Invoice")];
		await readAll(w);
		assert.ok(!w.imap.uids("INBOX").includes(filedAt));
		const back = (await rowsIn(w, receipts)).at(-1);
		assert.ok(back);
		await w.client.moveMails(accountId, [back.messageId], {
			to: inbox.mailboxId,
		});
		await runJobs(w);
		const { outbox } = await w.draft();
		const before = await idsIn(w, inbox);
		assert.equal(before.length, 6);
		const [labelled, hidden, unnumbered] = await rowsIn(w, inbox);
		assert.ok(labelled?.bodyStorageKey && hidden && unnumbered);
		const labelId = await labelOn(w, labelled.messageId);
		await w.client.message.hide(inbox.mailboxId, [hidden.messageId]);
		const [place] = await w.client.message.placesOf([hidden.messageId]);
		assert.ok(place);
		await w.client.message.leaveToRounds(place);
		await w.client.message.renumberUids(inbox.mailboxId, [
			{ messageId: unnumbered.messageId, uid: unnumbered.uid, newUid: 0 },
		]);
		const counted = await senderCount(w);
		const onServer = w.imap.messages("INBOX");
		let from = w.imap.log.length;
		t.mock.timers.tick(MINUTE_MS);

		await off(w);
		await runJobs(w);

		assert.deepEqual(heard(w, from), ["STATUS"]);
		assert.deepEqual(await idsIn(w, inbox), []);
		assert.deepEqual(await idsIn(w, receipts), []);
		assert.deepEqual(await w.threadRows(labelled.messageId), []);
		await assert.rejects(w.client.storage.retrieve(labelled.bodyStorageKey));
		assert.deepEqual(await labelsOf(w, labelled.messageId), [labelId]);
		assert.ok(await folderNow(w, receipts));
		assert.ok(
			await w.client.outboxMessage.get(accountConfigId, outbox.outboxMessageId),
		);
		assert.equal(
			(await w.client.account.get(accountId)).syncPhase,
			SyncPhase.complete,
		);
		assert.equal((await tick(w)).emptying, 0);

		t.mock.timers.tick(MINUTE_MS);
		deliver(w, "INBOX", "Invoice");
		t.mock.timers.tick(HOUR_MS);
		from = w.imap.log.length;
		await on(w);
		await runJobs(w, SYNC);

		assertOnlyRead(w, from);
		const rows = await rowsIn(w, inbox);
		assert.deepEqual(
			rows.slice(0, 6).map(({ messageId }) => messageId),
			before,
		);
		assert.ok(rows.every(({ bodyStorageKey }) => bodyStorageKey));
		for (const row of rows.slice(0, 6)) {
			assert.deepEqual(row.spamVerdict, { state: "NotChecked" });
		}
		assert.deepEqual(await labelsOf(w, labelled.messageId), [labelId]);
		assert.equal(await senderCount(w), (counted ?? 0) + 1);

		// Only the mail that came in while mail was off is new to the rule.
		await runJobs(w);
		assert.deepEqual(w.imap.messages("INBOX"), onServer);
		assert.equal((await rowsIn(w, receipts)).length, 2);
	});

	it("files a mail that was sent once, and shows it in Sent after that", async (t) => {
		const { w } = await arrange(t);
		const { accountConfigId } = w.account;
		const folder = await w.folder("Sent", {
			specialUse: MailboxSpecialUse.Sent,
		});
		const { outbox } = await w.draft();
		const { outboxMessageId } = outbox;
		await w.client.outboxQueue.send(accountConfigId, outboxMessageId);
		w.queue.sent.length = 0;

		await off(w);
		await w.client.outboxMessage.update(accountConfigId, outboxMessageId, {
			status: OutboxMessageStatus.sent,
			sentAt: Date.now(),
		});
		ask(w, { type: "APPEND_SENT_MESSAGE", outboxMessageId });
		ask(w, { type: "APPEND_SENT_MESSAGE", outboxMessageId });
		await runJobs(w);
		assert.equal(w.imap.uids("Sent").length, 1);

		await on(w);
		await runJobs(w);
		assert.equal((await rowsIn(w, folder)).length, 1);
		assert.equal(w.imap.commands("APPEND").length, 1);
	});

	for (const cursorState of [
		MailboxCursorState.normal,
		MailboxCursorState.cursor_invalid,
	]) {
		it(`ends with what was chosen last, for a folder that is ${cursorState}`, async (t) => {
			const { w, inbox, asked } = await arrange(t);
			const before = await idsIn(w, inbox);
			await w.client.mailbox.update(w.account.accountId, inbox.mailboxId, {
				cursorState,
			});
			const isAllBack = async () => {
				const rows = await rowsIn(w, inbox);
				assert.deepEqual(
					rows.map(({ messageId }) => messageId),
					before,
				);
				assert.ok(rows.every(({ bodyStorageKey }) => bodyStorageKey));
			};

			await off(w);
			await on(w);
			await runJobs(w);
			await isAllBack();

			await off(w);
			await runAt(w, 0);
			await on(w);
			// The newest job first.
			while (w.queue.sent.length > 0) await runAt(w, w.queue.sent.length - 1);
			await isAllBack();

			await off(w);
			await on(w);
			await off(w);
			await runJobs(w);
			assert.deepEqual(await idsIn(w, inbox), []);
			await on(w);
			await runJobs(w);
			await isAllBack();
			assertOnlyRead(w, asked);
		});
	}

	it("reads a folder whole when mail goes on while it lets go of a batch", async (t) => {
		const { w, inbox } = await arrange(t);
		const before = await idsIn(w, inbox);
		await off(w);
		let isOn = false;
		const message: IMessageRepository = Object.create(w.client.message, {
			letGo: {
				value: async (...ask: Parameters<IMessageRepository["letGo"]>) => {
					const went = await w.client.message.letGo(...ask);
					if (!isOn) await on(w);
					isOn = true;
					// The round of "on" finds the folder locked and leaves it.
					w.queue.sent.length = 0;
					return went;
				},
			},
		});
		const ctx = smallBatches(w, { client: { ...w.client, message } });
		while (!isOn) await runAt(w, 0, ctx);
		assert.deepEqual(await idsIn(w, inbox), []);

		await runJobs(w);

		assert.deepEqual(await idsIn(w, inbox), before);
	});

	it("goes on in another job when there is more", async (t) => {
		const { w, inbox } = await arrange(t);
		let isFirst = true;
		const message: IMessageRepository = Object.create(w.client.message, {
			letGo: {
				value: async (...ask: Parameters<IMessageRepository["letGo"]>) => {
					const [mailboxId, , ...dates] = ask;
					const went = await w.client.message.letGo(mailboxId, 2, ...dates);
					// As many as one job takes.
					const all = isFirst ? 1000 : went;
					isFirst = false;
					return all;
				},
			},
		});
		const ctx = smallBatches(w, { client: { ...w.client, message } });

		await off(w);
		while (isFirst) await runAt(w, 0, ctx);
		assert.equal((await rowsIn(w, inbox)).length, 3);
		await runJobs(w, undefined, ctx);

		assert.deepEqual(await rowsIn(w, inbox), []);
	});
});

describe("mail that goes off while a round reads a folder", () => {
	for (const isRead of [true, false]) {
		it(`leaves nothing, when the folder was ${isRead ? "read" : "never read"} before`, async (t) => {
			const { w, inbox, asked } = await arrange(t);
			const folder = isRead ? inbox : await w.folder("New");
			for (let i = 0; i < 7; i += 1) deliver(w, folder.fullPath);
			const message: IMessageRepository = Object.create(w.client.message);
			let saved = 0;
			message.saveSighted = async (write) => {
				saved += 1;
				if (saved === 2) await off(w);
				return w.client.message.saveSighted(write);
			};
			const ctx = smallBatches(w, { client: { ...w.client, message } });
			ask(w, { type: "SYNC_MESSAGES", mailboxId: folder.mailboxId });
			await runAt(w, 0, ctx);
			assert.ok(saved >= 2);
			const { highWaterMarkUid, lastSyncUid } = await folderNow(w, folder);
			assert.deepEqual([highWaterMarkUid, lastSyncUid], [0, 0]);

			await runJobs(w);

			assert.deepEqual(await rowsIn(w, folder), []);
			assertOnlyRead(w, asked);
		});
	}
});

describe("a change that waits when mail goes off", () => {
	const change = async (t: TestContext) => {
		const arranged = await arrange(t);
		const { w, inbox, receipts } = arranged;
		const { accountConfigId, accountId } = w.account;
		const [moved, erased, read, starred, ...others] = await rowsIn(w, inbox);
		assert.ok(moved && erased && read && starred);
		await w.client.moveMails(accountId, [moved.messageId], {
			to: receipts.mailboxId,
		});
		await w.client.trash.erase(accountId, [erased.messageId]);
		for (const [{ messageId }, flags] of [
			[read, { isRead: true }],
			[starred, { isStarred: true }],
		] as const) {
			await w.client.flagQueue.updateFlags(
				accountConfigId,
				messageId,
				accountId,
				flags,
			);
		}
		const waiting = [moved, erased, read, starred];
		await off(w);
		await runJobs(w, SYNC);
		assert.deepEqual(
			await idsIn(w, inbox),
			waiting.map(({ messageId }) => messageId),
		);
		assertOnlyRead(w, arranged.asked);
		return { ...arranged, moved, erased, read, starred, others };
	};

	it("is made once, and then its mail goes too", async (t) => {
		const { w, inbox, receipts, moved, read, starred, others } =
			await change(t);
		await runJobs(w);
		t.mock.timers.tick(5 * MINUTE_MS);
		await tick(w);
		await runJobs(w);

		assert.deepEqual(await rowsIn(w, inbox), []);
		assert.deepEqual(await rowsIn(w, receipts), []);
		assert.equal((await tick(w)).emptying, 0);
		assert.equal(w.imap.commands("MOVE").length, 1);
		assert.equal(w.imap.commands("EXPUNGE").length, 1);
		assert.equal(w.imap.uids("Receipts").length, 2);
		assert.deepEqual(w.imap.uids("INBOX"), [
			read.uid,
			starred.uid,
			...others.map(({ uid }) => uid),
		]);
		assert.deepEqual(w.imap.flagsOf("INBOX", read.uid), ["\\Seen"]);
		assert.deepEqual(w.imap.flagsOf("INBOX", starred.uid), ["\\Flagged"]);

		const from = w.imap.log.length;
		await on(w);
		await runJobs(w);
		assert.ok((await idsIn(w, receipts)).includes(moved.messageId));
		assertOnlyRead(w, from);
	});

	it("is put back when its job is lost, and nothing is erased", async (t) => {
		const { w, inbox, receipts } = await change(t);
		const onServer = w.imap.uids("INBOX");
		w.queue.sent.length = 0;
		await tick(w);
		await runJobs(w);
		assert.equal((await rowsIn(w, inbox)).length, 4);

		// The move is sent again and the erase is not.
		t.mock.timers.tick(2 * HOUR_MS);
		await tick(w);
		await runJobs(w);
		assert.equal((await rowsIn(w, inbox)).length, 2);
		t.mock.timers.tick(3 * 24 * HOUR_MS);
		await tick(w);
		await runJobs(w);

		assert.deepEqual(await rowsIn(w, inbox), []);
		assert.deepEqual(await rowsIn(w, receipts), []);
		assert.equal(w.imap.commands("EXPUNGE").length, 0);
		assert.deepEqual(w.imap.uids("INBOX"), onServer.slice(1));
	});
});

describe("a mailbox that can't be reached", () => {
	const kept = async (w: World, inbox: MailboxItem) => {
		await tick(w);
		await runJobs(w);
		assert.equal((await rowsIn(w, inbox)).length, 5);
	};

	for (const [why, state] of [
		["refused the last round", { lastError: "Invalid credentials" }],
		["ended its sign-in", { connectionState: ConnectionState.ReauthRequired }],
		[
			"was not read since a new sign-in",
			{ connectionState: ConnectionState.NotAuthenticated },
		],
	] as const) {
		it(`keeps its copy when it ${why}`, async (t) => {
			const { w, inbox, asked } = await arrange(t);
			const before = await folderNow(w, inbox);
			await w.client.account.update(w.account.accountId, state);

			await off(w);
			await kept(w, inbox);
			await on(w);
			w.queue.sent.length = 0;
			await off(w);
			await kept(w, inbox);

			assert.equal(w.imap.log.length, asked);
			assert.deepEqual(await folderNow(w, inbox), before);
			assert.equal((await tick(w)).emptying, 0);
		});
	}

	it("keeps its copy when it refuses the sign-in only now", async (t) => {
		const { w, inbox } = await arrange(t);
		await off(w);
		await assert.rejects(runAt(w, 0, smallBatches(w, refusing(w))));

		const { lastError } = await w.client.account.get(w.account.accountId);
		assert.equal(lastError, "Invalid credentials");
		// Nothing asks again, also when the server takes the sign-in by now.
		await kept(w, inbox);
		assert.equal((await tick(w)).emptying, 0);

		await on(w);
		await runJobs(w);
		await off(w);
		await runJobs(w);
		assert.deepEqual(await rowsIn(w, inbox), []);
	});

	it("keeps what is left when it stops answering halfway", async (t) => {
		const { w, inbox, receipts } = await arrange(t);
		await off(w);
		await runAt(w, 0);
		await runAt(w, 0);
		assert.deepEqual(await rowsIn(w, inbox), []);

		w.imap.refusesStatus.add("INBOX");
		await assert.rejects(runAt(w, 0), /refused to open the inbox/);

		assert.equal((await rowsIn(w, receipts)).length, 1);
	});
});

it("an account whose mail was already off keeps its copy", async (t) => {
	const { w, inbox, asked } = await arrange(t);
	await w.client.account.update(w.account.accountId, {
		syncedServices: [Calendar],
	});
	await off(w);
	assert.equal((await tick(w)).emptying, 0);
	await runJobs(w);

	assert.equal((await rowsIn(w, inbox)).length, 5);
	assert.equal(w.imap.log.length, asked);
});

it("a folder that is deleted with its mail while mail is off keeps it on the server", async (t) => {
	const { w, receipts } = await arrange(t);
	await off(w);
	await runJobs(w);
	await w.client.mailboxQueue.deleteMailbox(
		receipts.mailboxId,
		w.account.accountId,
		{ permanent: true },
	);
	await runJobs(w);

	assert.equal(w.imap.uids("Receipts").length, 1);
	assert.equal((await folderNow(w, receipts)).syncStatus, "failed");
});
