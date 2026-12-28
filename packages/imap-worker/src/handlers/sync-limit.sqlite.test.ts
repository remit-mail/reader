import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { handlers } from "@remit/backend/handlers";
import {
	filterRuleFromClauses,
	type IMailboxRepository,
	type IMessageRepository,
	type MailboxItem,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	AccountService,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	MailboxSpecialUse,
} from "@remit/domain-enums";
import type { MailboxManagementEvent } from "@remit/mailbox-service";
import type { ProcessContext } from "../context.js";
import type { SyncMailboxesEvent } from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { handleFlagPush } from "./flag-push.js";
import { processMailboxManagement } from "./mailbox-management.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessageBody } from "./sync-message-body.js";
import { syncMessages } from "./sync-messages.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/** Batches of a few mails, so a handful of mails takes several jobs. */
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

/** Runs the next job that waits, of the lists before the texts as the worker does. */
const runJob = async (w: World, ctx = smallBatches(w)): Promise<boolean> => {
	const types = ["SYNC_MAILBOXES", "SYNC_MESSAGES", "SYNC_MESSAGE_BODY"];
	const at = types
		.map((type) => w.queue.sent.findIndex(({ body }) => body.type === type))
		.find((index) => index !== -1);
	if (at === undefined) return false;
	const [{ body }] = w.queue.sent.splice(at, 1);
	if (body.type === "SYNC_MAILBOXES") await syncMailboxes(body as never, ctx);
	if (body.type === "SYNC_MESSAGES") await syncMessages(body as never, ctx);
	if (body.type === "SYNC_MESSAGE_BODY") {
		await syncMessageBody(body as never, ctx, 1);
	}
	return true;
};

const runJobs = async (w: World): Promise<number> => {
	let ran = 0;
	while (await runJob(w)) {
		ran += 1;
		assert.ok(ran < 200, "the jobs keep asking for each other");
	}
	return ran;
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

const ALL_MAIL = "";

/** The day so many days ago, in a time zone an hour before UTC. */
const daysAgo = (days: number): string =>
	`${new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10)}T00:00:00+01:00`;

/** What the settings page does. */
const choose = async (w: World, syncFrom: string): Promise<void> => {
	const { accountId, accountConfigId } = w.account;
	const answer = await handlers.AccountDetailOperations_updateAccount(
		{
			request: { params: { accountId }, requestBody: { syncFrom } },
		} as never,
		{ client: w.client, identity: { accountConfigId } } as never,
	);
	assert.equal((answer as { syncFrom: string }).syncFrom, syncFrom);
};

let sent = 0;
const deliver = (w: World, path: string, ageMs: number, subject = "test") => {
	sent += 1;
	return w.imap.deliver(path, mail(`<limit-${sent}@example.com>`, subject), {
		internalDate: new Date(Date.now() - ageMs),
	});
};

/** The older mails first, as a server that got them one by one numbers them. */
const deliverMails = (
	w: World,
	path: string,
	older: number,
	newer: number,
) => ({
	older: Array.from({ length: older }, () => deliver(w, path, YEAR_MS)),
	newer: Array.from({ length: newer }, () => deliver(w, path, 5 * DAY_MS)),
});

const rowsIn = async (w: World, { mailboxId }: MailboxItem) =>
	(await w.client.message.listAllByMailbox(mailboxId)).toSorted(
		(a, b) => a.uid - b.uid,
	);

const uidsIn = async (w: World, folder: MailboxItem) =>
	(await rowsIn(w, folder)).map(({ uid }) => uid);

const uidsWithText = async (w: World, folder: MailboxItem) =>
	(await rowsIn(w, folder))
		.filter(({ bodyStorageKey }) => bodyStorageKey)
		.map(({ uid }) => uid);

const folderNow = (w: World, { mailboxId }: MailboxItem) =>
	w.client.mailbox.get(w.account.accountId, mailboxId);

const READS = [
	"NAMESPACE",
	"LIST",
	"STATUS",
	"EXAMINE",
	"SEARCH",
	"FETCH",
	"BODY",
];

const assertOnlyRead = ({ imap }: World) =>
	assert.deepEqual(
		imap.log.filter((line) => !READS.includes(line.split(" ")[0] ?? "")),
		[],
	);

const fileInto = async (
	w: World,
	subject: string,
	{ mailboxId }: MailboxItem,
) => {
	const { accountConfigId } = w.account;
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: subject,
		color: "blue",
	} as never);
	await w.client.filter.create({
		accountConfigId,
		name: "files it",
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: [{ field: FilterClauseField.Subject, value: subject }],
		}),
		scope: FilterScope.Standing,
		actionMailboxId: mailboxId,
		actionLabelId: labelId,
	});
	return labelId;
};

for (const condstore of [true, false]) {
	describe(`a choice during a first read, on a server ${condstore ? "with" : "without"} a change counter`, () => {
		it("stops older mail and older texts, and all mail brings them back", async () => {
			const w = await store.world();
			w.imap.condstore = condstore;
			const inbox = await w.folder("INBOX");
			const archive = await w.folder("Archive");
			const mails = deliverMails(w, "INBOX", 8, 4);
			const archived = deliverMails(w, "Archive", 8, 1);
			await accountSync(w);
			// Two batches of the inbox: its newer mails and two of its older ones.
			await runJob(w);
			while ((await rowsIn(w, inbox)).length < 6) await runJob(w);
			const listed = await uidsIn(w, inbox);
			assert.deepEqual(listed, [...mails.older.slice(-2), ...mails.newer]);
			assert.deepEqual(await uidsWithText(w, inbox), []);

			await choose(w, daysAgo(90));
			await runJobs(w);

			assert.deepEqual(await uidsIn(w, inbox), mails.newer);
			assert.deepEqual(await uidsWithText(w, inbox), mails.newer);
			assert.deepEqual(await uidsIn(w, archive), archived.newer);
			assert.deepEqual(await uidsWithText(w, archive), archived.newer);
			assert.equal((await folderNow(w, inbox)).messageCount, 12);
			await accountSync(w);
			assert.equal(await runJobs(w), 0, "a folder is read for ever");

			await choose(w, ALL_MAIL);
			await runJobs(w);

			for (const [folder, { older, newer }] of [
				[inbox, mails],
				[archive, archived],
			] as const) {
				assert.deepEqual(await uidsIn(w, folder), [...older, ...newer]);
				assert.deepEqual(await uidsWithText(w, folder), [...older, ...newer]);
			}
			await accountSync(w);
			assert.equal(await runJobs(w), 0);
			assertOnlyRead(w);
		});
	});
}

describe("a date saved while the job for old mail stands still", () => {
	for (const job of ["got lost", "was stopped"]) {
		it(`lets only newer mail get its text, to the last one, when the job ${job}`, async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			const w = await store.world();
			const inbox = await w.folder("INBOX");
			const waiting = (type: string) =>
				w.queue.sent.filter(({ body }) => body.type === type).length;
			const listAll = async () => {
				while (waiting("SYNC_MAILBOXES") + waiting("SYNC_MESSAGES") > 0) {
					await runJob(w);
				}
			};
			const older = deliverMails(w, "INBOX", 5, 0).older;
			await accountSync(w);
			await listAll();
			// The job that waits holds only older mail.
			const newer = deliverMails(w, "INBOX", 0, 5).newer;
			await accountSync(w);
			await listAll();
			assert.deepEqual(await uidsIn(w, inbox), [...older, ...newer]);
			await choose(w, daysAgo(90));
			await listAll();
			assert.deepEqual(await uidsIn(w, inbox), newer);
			assert.deepEqual(await uidsWithText(w, inbox), []);
			assert.equal(waiting("SYNC_MESSAGE_BODY"), 1);

			if (job === "got lost") {
				w.queue.sent.length = 0;
				t.mock.timers.tick(DAY_MS / 12);
				await accountSync(w);
			}
			await runJobs(w);

			assert.deepEqual(await uidsWithText(w, inbox), newer);
			await accountSync(w);
			assert.equal(await runJobs(w), 0);
		});
	}
});

describe("a date saved while mail is off", () => {
	it("counts once mail goes on", async () => {
		const w = await store.world();
		const { accountId } = w.account;
		const inbox = await w.folder("INBOX");
		const { newer } = deliverMails(w, "INBOX", 8, 4);
		await accountSync(w);
		while ((await rowsIn(w, inbox)).length < 6) await runJob(w);

		await w.client.account.update(accountId, {
			syncedServices: [AccountService.Calendar],
		});
		const asked = w.imap.log.length;
		await choose(w, daysAgo(90));
		await runJobs(w);
		assert.equal(w.imap.log.length, asked);
		assert.deepEqual(await uidsWithText(w, inbox), []);

		await w.client.account.update(accountId, {
			syncedServices: [AccountService.Mail],
		});
		await accountSync(w);
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), newer);
		assert.deepEqual(await uidsWithText(w, inbox), newer);
	});
});

describe("an account with a date from the start", () => {
	it("never fetches an older mail, also when somebody marks it elsewhere", async () => {
		const w = await store.world();
		await choose(w, daysAgo(90));
		w.queue.sent.length = 0;
		const inbox = await w.folder("INBOX");
		const { older, newer } = deliverMails(w, "INBOX", 4, 2);
		await accountSync(w);
		await runJobs(w);
		w.imap.store("INBOX", [...older, ...newer], ["\\Flagged"]);
		await accountSync(w);
		await runJobs(w);
		// It has the highest number of all, and is as old.
		const movedIn = deliver(w, "INBOX", YEAR_MS);
		const arrived = deliver(w, "INBOX", 0);
		await accountSync(w);
		await runJobs(w);

		assert.deepEqual(await uidsIn(w, inbox), [...newer, arrived]);
		const fetched = w.imap.log.filter((line) => /^(FETCH|BODY) /.test(line));
		for (const uid of older) {
			assert.ok(!fetched.some((line) => line.split(/[ ,]/).includes(`${uid}`)));
		}
		assert.ok(
			!w.imap.commands("BODY").some((line) => line.includes(`${movedIn}`)),
		);
		assertOnlyRead(w);
	});

	it("shows how many of the mails in Remit are unread", async () => {
		const w = await store.world();
		await choose(w, daysAgo(90));
		const inbox = await w.folder("INBOX");
		const { newer } = deliverMails(w, "INBOX", 4, 3);
		await runJobs(w);
		assert.equal((await folderNow(w, inbox)).unseenCount, 3);

		w.imap.store("INBOX", newer.slice(0, 1), ["\\Seen"]);
		await accountSync(w);
		await runJobs(w);
		const { unseenCount, messageCount } = await folderNow(w, inbox);
		assert.deepEqual([unseenCount, messageCount], [2, 7]);
	});
});

describe("mail around the first moment of the chosen day", () => {
	const DAY = "2026-03-10T00:00:00-08:00";
	const START = Date.parse(DAY);
	const HOUR_MS = DAY_MS / 24;
	const deliverAt = (w: World, path: string, at: number) =>
		deliver(w, path, Date.now() - at);

	for (const condstore of [true, false]) {
		for (const zoneHours of [-12, 0, 14]) {
			it(`is there from that moment on, and stays or stays away, on a server at UTC${zoneHours} ${condstore ? "with" : "without"} a change counter`, async (t) => {
				t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
				const w = await store.world();
				Object.assign(w.imap, { condstore, zoneHours });
				const inbox = await w.folder("INBOX");
				const before = [-40, -20, -1, -1 / 3600].map((hours) =>
					deliverAt(w, "INBOX", START + hours * HOUR_MS),
				);
				const from = [0, 1, 20, 40].map((hours) =>
					deliverAt(w, "INBOX", START + hours * HOUR_MS),
				);
				const isStill = async (uids: number[]) => {
					assert.deepEqual(await uidsWithText(w, inbox), uids);
					t.mock.timers.tick(DAY_MS);
					w.imap.store("INBOX", before, ["\\Flagged"]);
					await accountSync(w);
					await runJobs(w);
					await accountSync(w);
					assert.equal(await runJobs(w), 0);
					assert.deepEqual(await uidsWithText(w, inbox), uids);
				};

				await choose(w, DAY);
				await runJobs(w);
				await isStill(from);

				await choose(w, ALL_MAIL);
				await runJobs(w);
				await isStill([...before, ...from]);

				await choose(w, DAY);
				await runJobs(w);
				await isStill(from);
			});
		}
	}

	it("keeps its folder from being deleted when it is just too early", async () => {
		const w = await store.world();
		await choose(w, DAY);
		await w.folder("INBOX");
		const work = await w.folder("Work");
		const early = deliverAt(w, "Work", START - HOUR_MS);
		const shown = deliverAt(w, "Work", START);
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, work), [shown]);
		// It came in after the last round.
		const arrived = deliver(w, "Work", 0);

		await w.client.mailboxQueue.deleteMailbox(
			work.mailboxId,
			w.account.accountId,
			{ permanent: true },
		);
		const job = w.queued().at(-1) as unknown as MailboxManagementEvent;
		await processMailboxManagement(job, w.ctx(), 1, async () => 3);

		const { syncFailureReason } = await folderNow(w, work);
		assert.match(syncFailureReason, /1 older message that Remit/);
		assert.deepEqual(w.imap.uids("Work"), [early, shown, arrived]);
	});
});

describe("the update of an account that had a number of months", () => {
	const chosenBefore = (w: World, months: number) => {
		const { accountConfigId, accountId } = w.account;
		return w.client.accountSetting.upsert({
			accountConfigId,
			name: `AccountSyncMonths#${accountId}`,
			value: { kind: "Number", value: months },
		});
	};
	const update = () =>
		store.runMigration("app", "20261228073328_sync_from_a_date");
	const shown = async (w: World) =>
		(
			(await handlers.AccountDetailOperations_updateAccount(
				{
					request: {
						params: { accountId: w.account.accountId },
						requestBody: { displayName: "Mine" },
					},
				} as never,
				{
					client: w.client,
					identity: { accountConfigId: w.account.accountConfigId },
				} as never,
			)) as { syncFrom: string }
		).syncFrom;

	it("takes nothing away and fetches nothing again", async (t) => {
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.parse("2026-12-28T09:00:00Z"),
		});
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		deliver(w, "INBOX", 2 * YEAR_MS);
		// The first day of the account, for somebody far to the east and far to the west.
		const firstDay = [
			"2025-12-28T00:00:00+13:00",
			"2025-12-28T23:59:59-11:00",
		].map((at) => deliver(w, "INBOX", Date.now() - Date.parse(at)));
		const newer = deliver(w, "INBOX", 0);
		await choose(w, "2025-12-27T00:00:00Z");
		await runJobs(w);
		assert.deepEqual(await uidsWithText(w, inbox), [...firstDay, newer]);
		await chosenBefore(w, 12);
		const before = await rowsIn(w, inbox);
		w.imap.log.length = 0;

		update();

		assert.equal(await shown(w), "2025-12-28T00:00:00+14:00");
		await accountSync(w);
		assert.equal(await runJobs(w), 0);
		assert.deepEqual(await rowsIn(w, inbox), before);
		assert.deepEqual(w.imap.commands("FETCH"), []);
		assert.deepEqual(w.imap.commands("BODY"), []);

		// The self-hosted update reads the folders once more, for mail that had aged out.
		await w.client.mailbox.readAgain(w.account.accountId, "NewestDown");
		await accountSync(w);
		await runJobs(w);
		assert.deepEqual(await rowsIn(w, inbox), before);
		assert.deepEqual(w.imap.commands("BODY"), []);

		// The same day in the time zone of the person.
		await choose(w, "2025-12-28T00:00:00+13:00");
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), [...firstDay, newer]);
	});

	it("leaves mail that comes back where it is, and files new mail", async (t) => {
		// The migration takes the time of the database, and no test can set that.
		const now = Date.now();
		const chosenAt = now - 90 * DAY_MS;
		t.mock.timers.enable({ apis: ["Date"], now: chosenAt });
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await fileInto(w, "Invoice", await w.folder("Receipts"));
		t.mock.timers.setTime(now);
		const agedOut = deliver(w, "INBOX", 70 * DAY_MS, "Invoice");
		const known = deliver(w, "INBOX", 0);
		await choose(w, daysAgo(31));
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), [known]);
		t.mock.timers.setTime(chosenAt);
		await chosenBefore(w, 1);
		t.mock.timers.setTime(now);
		deliver(w, "INBOX", 0, "Invoice");

		update();
		await w.client.mailbox.readAgain(w.account.accountId, "NewestDown");
		await accountSync(w);
		await runJobs(w);
		await w.runChanges();

		assert.deepEqual(await uidsIn(w, inbox), [agedOut, known]);
		assert.deepEqual(w.imap.uids("INBOX"), [agedOut, known]);
	});
});

describe("a choice while a batch runs", () => {
	it("isn't undone by the position of that batch", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await choose(w, daysAgo(90));
		const { older, newer } = deliverMails(w, "INBOX", 5, 2);
		await accountSync(w);
		let isChosen = false;
		const mailbox: IMailboxRepository = Object.create(w.client.mailbox, {
			savePosition: {
				value: async (
					...write: Parameters<IMailboxRepository["savePosition"]>
				) => {
					if (!isChosen) {
						isChosen = true;
						await choose(w, ALL_MAIL);
					}
					return w.client.mailbox.savePosition(...write);
				},
			},
		});
		await runJob(w, smallBatches(w, { ...w.client, mailbox }));
		while (!isChosen) {
			await runJob(w, smallBatches(w, { ...w.client, mailbox }));
		}
		await runJobs(w);

		assert.deepEqual(await uidsIn(w, inbox), [...older, ...newer]);
	});
});

describe("new mail that waits when somebody chooses", () => {
	it("still goes through the filters", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const receipts = await w.folder("Receipts");
		await fileInto(w, "Invoice", receipts);
		const known = deliver(w, "INBOX", 0);
		await accountSync(w);
		await runJobs(w);
		t.mock.timers.tick(DAY_MS);
		const waiting = deliver(w, "INBOX", 0, "Invoice");
		// Remit can't reach the server for some days.
		t.mock.timers.tick(3 * DAY_MS);

		await choose(w, daysAgo(90));
		await runJobs(w);
		assert.deepEqual(await uidsWithText(w, inbox), [known, waiting]);
		await w.runChanges();

		assert.deepEqual(await uidsIn(w, inbox), [known]);
		assert.deepEqual(w.imap.uids("INBOX"), [known]);
		assert.equal((await rowsIn(w, receipts)).length, 1);
	});
});

describe("mail that an earlier date brings in", () => {
	it("gets its text and labels, and stays where it is and unread", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const receipts = await w.folder("Receipts");
		const labelId = await fileInto(w, "Invoice", receipts);
		// A rule only looks at mail that is newer than the rule.
		t.mock.timers.tick(DAY_MS);
		const old = deliver(w, "INBOX", 0, "Invoice");
		t.mock.timers.tick(YEAR_MS);
		await choose(w, daysAgo(90));
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), []);

		await choose(w, daysAgo(730));
		const arrived = deliver(w, "INBOX", -1000, "Invoice");
		await runJobs(w);
		assert.deepEqual(await uidsWithText(w, inbox), [old, arrived]);
		assertOnlyRead(w);
		await w.runChanges();

		assert.deepEqual(await uidsIn(w, inbox), [old]);
		assert.deepEqual(w.imap.uids("INBOX"), [old]);
		const [row] = await rowsIn(w, inbox);
		assert.ok(row);
		const labels = await w.client.messageLabel.listByMessageId(row.messageId);
		assert.deepEqual(
			labels.map((label) => label.labelId),
			[labelId],
		);
		assert.deepEqual(row.spamVerdict, { state: "NotChecked" });
		// The rule still files a mail that is new, and only that one counts for its sender.
		assert.equal((await rowsIn(w, receipts)).length, 1);
		const { accountConfigId } = w.account;
		const [sender] = await w.client.address.getAddress(accountConfigId, [
			deriveAddressId(accountConfigId, "friend@example.com"),
		]);
		assert.equal(sender?.inboundCount, 1);
	});
});

/** Marks mails with a star that waits for its job. */
const star = async (w: World, mails: readonly { messageId: string }[]) => {
	const { accountConfigId, accountId } = w.account;
	for (const { messageId } of mails) {
		await w.client.flagQueue.updateFlags(
			accountConfigId,
			messageId,
			accountId,
			{ isStarred: true },
		);
	}
};

describe("older mail that Remit still has, because a star waits", () => {
	/** Remit has the last two of four older mails. */
	const arrange = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const archive = await w.folder("Archive");
		const { older, newer } = deliverMails(w, "INBOX", 4, 1);
		await accountSync(w);
		await runJob(w);
		while ((await rowsIn(w, inbox)).length === 0) await runJob(w);
		await star(w, (await rowsIn(w, inbox)).slice(0, 2));
		await choose(w, daysAgo(90));
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), [...older.slice(-2), ...newer]);
		return { w, inbox, archive, older, newer };
	};
	const idsOf = async (w: World, folder: MailboxItem) =>
		(await rowsIn(w, folder)).map(({ messageId }) => messageId);

	it("keeps its row when the server numbers the folder again", async () => {
		const { w, inbox } = await arrange();
		const before = await idsOf(w, inbox);
		// Everything gets another number.
		w.imap.expunge("INBOX", 1);
		w.imap.renumber("INBOX", 777);
		await accountSync(w);
		await runJobs(w);
		await accountSync(w);
		await runJobs(w);

		assert.deepEqual(await idsOf(w, inbox), before);
		assert.deepEqual(await uidsIn(w, inbox), [2, 3, 4]);
		assertOnlyRead(w);
	});

	it("takes its row along when another program moves it", async () => {
		const { w, inbox, archive, older } = await arrange();
		const [moved] = await rowsIn(w, inbox);
		assert.ok(moved);
		const { raw, internalDate } = w.imap
			.folder("INBOX")
			.messages.get(moved.uid) as { raw: Buffer; internalDate: Date };
		w.imap.expunge("INBOX", moved.uid);
		w.imap.deliver("Archive", raw, { internalDate });
		for (let round = 0; round < 3; round++) {
			await accountSync(w);
			await runJobs(w);
		}

		assert.deepEqual(await idsOf(w, archive), [moved.messageId]);
		assert.ok(!(await uidsIn(w, inbox)).includes(older[2] ?? 0));
	});
});

describe("letting go of the copy of older mail", () => {
	const arrange = async (older: number, newer: number) => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const mails = deliverMails(w, "INBOX", older, newer);
		await accountSync(w);
		await runJobs(w);
		assert.deepEqual(await uidsWithText(w, inbox), [
			...mails.older,
			...mails.newer,
		]);
		return { w, inbox, mails };
	};

	it("keeps the labels, which come back with the mail when somebody chooses all mail", async () => {
		const { w, inbox, mails } = await arrange(4, 2);
		const { accountConfigId } = w.account;
		const before = await rowsIn(w, inbox);
		const [labelled] = before;
		assert.ok(labelled?.bodyStorageKey);
		const { labelId } = await w.client.label.create({
			accountConfigId,
			name: "Keep",
			color: "blue",
		} as never);
		await w.client.messageLabel.apply({
			messageId: labelled.messageId,
			labelId,
			accountConfigId,
		});
		const hasFile = () =>
			w.client.storage.retrieve(labelled.bodyStorageKey as string).then(
				() => true,
				() => false,
			);
		assert.equal(await hasFile(), true);

		await choose(w, daysAgo(90));
		await runJobs(w);

		assert.deepEqual(await uidsIn(w, inbox), mails.newer);
		assert.equal((await folderNow(w, inbox)).unseenCount, 2);
		assert.deepEqual(await w.threadRows(labelled.messageId), []);
		assert.equal(await hasFile(), false);
		await accountSync(w);
		assert.equal(await runJobs(w), 0);

		await choose(w, ALL_MAIL);
		await runJobs(w);

		const ids = (rows: { messageId: string }[]) =>
			rows.map(({ messageId }) => messageId);
		assert.deepEqual(ids(await rowsIn(w, inbox)), ids(before));
		assert.equal((await uidsWithText(w, inbox)).length, 6);
		assert.deepEqual(
			(await w.client.messageLabel.listByMessageId(labelled.messageId)).map(
				(label) => label.labelId,
			),
			[labelId],
		);
		assert.equal((await folderNow(w, inbox)).unseenCount, 6);
		assertOnlyRead(w);
		assert.deepEqual(w.imap.uids("INBOX"), [...mails.older, ...mails.newer]);
	});

	it("leaves mail with a waiting change until the server has that change", async () => {
		const { w, inbox, mails } = await arrange(5, 1);
		const { accountId } = w.account;
		const work = await w.folder("Work");
		const [starred, moved, erased] = await rowsIn(w, inbox);
		assert.ok(starred && moved && erased);
		await star(w, [starred]);
		await w.client.moveMails(accountId, [moved.messageId], {
			to: work.mailboxId,
		});
		await w.client.trash.erase(accountId, [erased.messageId]);

		await choose(w, daysAgo(90));
		await runJobs(w);
		assert.deepEqual(await uidsIn(w, inbox), [
			...mails.older.slice(0, 3),
			...mails.newer,
		]);
		assertOnlyRead(w);

		await w.runChanges();
		const [change] = w.queued().filter(({ type }) => type === "FLAG_PUSH");
		await handleFlagPush(change as never, w.ctx(), 1);
		await accountSync(w);
		await runJobs(w);

		assert.deepEqual(await uidsIn(w, inbox), mails.newer);
		assert.deepEqual(await uidsIn(w, work), []);
		assert.equal(w.imap.uids("Work").length, 1);
		const [first, , , ...rest] = mails.older;
		assert.deepEqual(w.imap.uids("INBOX"), [first, ...rest, ...mails.newer]);
		assert.ok(w.imap.messages("INBOX")[0]?.flags.includes("\\Flagged"));
	});

	it("never takes mail because time goes by", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { w, inbox, mails } = await arrange(0, 3);
		await choose(w, daysAgo(30));
		await runJobs(w);

		t.mock.timers.tick(2 * YEAR_MS);
		await accountSync(w);
		assert.equal(await runJobs(w), 0);

		assert.deepEqual(await uidsWithText(w, inbox), mails.newer);
	});

	it("goes on in another job when there is more", async () => {
		const { w, inbox, mails } = await arrange(5, 1);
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
		const ctx = smallBatches(w, { ...w.client, message });
		await choose(w, daysAgo(90));
		while (isFirst) await runJob(w, ctx);
		assert.equal((await rowsIn(w, inbox)).length, 4);
		assert.equal(
			w.queued().filter(({ type }) => type === "SYNC_MESSAGES").length,
			1,
		);

		while (await runJob(w, ctx));

		assert.deepEqual(await uidsIn(w, inbox), mails.newer);
		assert.equal(
			(await w.client.account.get(w.account.accountId)).syncPhase,
			"complete",
		);
	});

	it("brings all mail back when somebody chooses that meanwhile", async () => {
		const { w, inbox, mails } = await arrange(5, 1);
		let isChosen = false;
		const message: IMessageRepository = Object.create(w.client.message, {
			letGo: {
				value: async (...ask: Parameters<IMessageRepository["letGo"]>) => {
					if (!isChosen) {
						isChosen = true;
						await choose(w, ALL_MAIL);
					}
					return w.client.message.letGo(...ask);
				},
			},
		});
		const ctx = smallBatches(w, { ...w.client, message });
		await choose(w, daysAgo(90));
		while (!isChosen) await runJob(w, ctx);
		assert.deepEqual(await uidsIn(w, inbox), mails.newer);

		await runJobs(w);

		assert.deepEqual(await uidsWithText(w, inbox), [
			...mails.older,
			...mails.newer,
		]);
	});
});

describe("older mail that Remit doesn't show", () => {
	const arrange = async (path: string, specialUse?: "Trash") => {
		const w = await store.world();
		await choose(w, daysAgo(90));
		await w.folder("INBOX");
		const folder = await w.folder(path, { specialUse });
		const mails = deliverMails(w, path, 2, 1);
		await runJobs(w);
		w.queue.sent.length = 0;
		w.imap.log.length = 0;
		return { w, folder, mails };
	};

	for (const request of [{ permanent: true }, { moveMailTo: "Trash" }]) {
		it(`keeps its folder from being deleted with ${JSON.stringify(request)}`, async () => {
			const { w, folder, mails } = await arrange("Work");
			await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
			await w.client.mailboxQueue.deleteMailbox(
				folder.mailboxId,
				w.account.accountId,
				request,
			);
			const job = w.queued().at(-1) as unknown as MailboxManagementEvent;
			await processMailboxManagement(job, w.ctx(), 1, async () => 3);

			const { syncStatus, syncFailureReason } = await folderNow(w, folder);
			assert.equal(syncStatus, "failed");
			assert.match(
				syncFailureReason,
				/2 older messages that Remit doesn’t show/,
			);
			assert.deepEqual(w.imap.uids("Work"), [...mails.older, ...mails.newer]);
			assert.equal((await rowsIn(w, folder)).length, 1);
		});
	}

	it("stays in Trash on the server when Trash is emptied", async () => {
		const { w, folder, mails } = await arrange(
			"Trash",
			MailboxSpecialUse.Trash,
		);
		await w.client.trash.emptyTrash(
			w.account.accountConfigId,
			w.account.accountId,
		);
		await w.runChanges();

		assert.deepEqual(w.imap.uids("Trash"), mails.older);
		assert.deepEqual(await rowsIn(w, folder), []);
	});
});
