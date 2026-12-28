import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	loadFolderAppointmentsForAccount,
	writeFolderRoleAppointment,
} from "@remit/backend/folder-role-appointments";
import type { MailboxItem } from "@remit/data-ports";
import { MailboxSpecialUse, MailboxSyncStatus } from "@remit/domain-enums";
import {
	type FolderDeleteRequest,
	LOST_AFTER_MILLIS,
	type MailboxManagementEvent,
	MoveBrokenOffError,
	RefusedForNowError,
} from "@remit/mailbox-service";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import { processEvent } from "../processor.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { processMailboxManagement } from "./mailbox-management.js";
import { syncMailboxes } from "./sync-mailboxes.js";

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let work: MailboxItem;
let child: MailboxItem;
let message: SeededMessage;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const arrange = async () => {
	w = await store.world();
	await w.folder("INBOX");
	await w.folder("Archive");
	work = await w.folder("Work");
	child = await w.folder("Work/Clients");
	message = await w.message(work);
};

const lastJob = () => w.queued().at(-1) as unknown as MailboxManagementEvent;

const run = (job = lastJob(), ctx = w.ctx(), receiveCount = 1) =>
	processMailboxManagement(job, ctx, receiveCount);

const create = (path: string) =>
	w.client.mailboxQueue.createMailbox(
		{ ...work, fullPath: path, uidValidity: 0, messageCount: 0 },
		w.account.accountId,
		true,
	);

const rename = (path: string) =>
	w.client.mailboxQueue.renameMailbox(
		work.mailboxId,
		path,
		w.account.accountId,
	);

const erase = (request: FolderDeleteRequest = { permanent: true }) =>
	w.client.mailboxQueue.deleteMailbox(
		work.mailboxId,
		w.account.accountId,
		request,
	);

const syncFolders = () =>
	syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			explicitRequest: true,
			eventId: "round",
			timestamp: Date.now(),
			accountId: w.account.accountId,
		},
		w.ctx(),
	);

/** What the app shows of one folder. */
const shown = async (path: string) => {
	const row = await w.client.mailbox.findByPath(w.account.accountId, path);
	return row && [row.mailboxId, row.syncStatus, row.syncFailureReason];
};

const assertAsBefore = async (reason: RegExp) => {
	const [mailboxId, status, why] = (await shown("Work")) ?? [];
	assert.deepEqual([mailboxId, status], [work.mailboxId, "failed"]);
	assert.match(`${why}`, reason);
	assert.ok(w.imap.hasFolder("Work"));
	assert.equal((await w.row(message.messageId))?.mailboxId, work.mailboxId);
};

describe("making a folder", () => {
	it("makes it on the server, and it is there once when the job comes twice", async () => {
		await arrange();
		await create("Receipts");

		await run();
		await run();

		assert.equal((await shown("Receipts"))?.[1], MailboxSyncStatus.synced);
		assert.deepEqual(w.imap.commands("CREATE"), ["CREATE Receipts"]);
	});

	it("takes a folder that the server already has", async () => {
		await arrange();
		await create("Receipts");
		w.imap.addFolder("Receipts");

		await run();

		assert.equal((await shown("Receipts"))?.[1], MailboxSyncStatus.synced);
	});

	it("shows the reason of the server when it is refused", async () => {
		await arrange();
		await create("Receipts");
		w.imap.failNext.CREATE = imapError("NOPERM", "Permission denied");

		await run();

		assert.deepEqual((await shown("Receipts"))?.slice(1), [
			MailboxSyncStatus.failed,
			"Permission denied",
		]);
	});
});

describe("renaming a folder", () => {
	const assertRenamed = async () => {
		assert.equal((await shown("Projects"))?.[0], work.mailboxId);
		assert.equal((await shown("Projects"))?.[1], MailboxSyncStatus.synced);
		assert.equal((await shown("Projects/Clients"))?.[0], child.mailboxId);
		assert.equal((await w.row(message.messageId))?.mailboxId, work.mailboxId);
	};

	it("takes the folders in it and all mail along", async () => {
		await arrange();
		await rename("Projects");

		await run();

		await assertRenamed();
	});

	it("is taken over by a folder sync when it happened without an answer", async () => {
		await arrange();
		await rename("Projects");
		w.imap.justBefore.set("RENAME Work Projects", () =>
			w.imap.renameFolder("Work", "Projects"),
		);
		await run();

		await syncFolders();

		await assertRenamed();
		assert.equal(w.imap.commands("RENAME").length, 1);
	});

	for (const by of ["its job", "a folder sync"]) {
		it(`keeps its mail, its filter and its role when ${by} ends it`, async () => {
			await arrange();
			const { accountConfigId, accountId } = w.account;
			await w.client.filter.create({
				accountConfigId,
				name: "Invoices",
				scope: "Standing",
				rule: { version: 1, test: { test: "hasWords", words: ["invoice"] } },
				actionMailboxId: work.mailboxId,
			});
			await writeFolderRoleAppointment(
				w.client.accountSetting,
				accountConfigId,
				w.account,
				"Archive",
				work.mailboxId,
				"Work",
			);
			const placed = async () => {
				const row = await w.row(message.messageId);
				return [row?.mailboxId, row?.uid, row?.status];
			};
			const before = await placed();
			await rename("Projects");

			if (by === "a folder sync") w.imap.renameFolder("Work", "Projects");
			else await run();
			await syncFolders();
			await w.sync(work.mailboxId);

			assert.deepEqual(await placed(), before);
			const [filter] =
				await w.client.filter.listByAccountConfig(accountConfigId);
			assert.deepEqual(
				[filter.actionMailboxId, filter.state],
				[work.mailboxId, "Active"],
			);
			const roles = await loadFolderAppointmentsForAccount(
				w.client.accountSetting,
				accountConfigId,
				accountId,
			);
			assert.equal(roles.get("Archive")?.lastKnownPath, "Projects");
		});
	}

	it("stays as it was when the server refuses or another program took it", async () => {
		for (const [happens, reason] of [
			[
				() => {
					w.imap.failNext.RENAME = imapError("ALREADYEXISTS", "Mailbox exists");
				},
				/Mailbox exists/,
			],
			[
				() => {
					w.imap.failNext.RENAME = new RefusedForNowError("LIMIT");
				},
				/takes nothing more from this account for now/,
			],
			[
				() => {
					w.imap.failNext.RENAME = new Error("Connection reset");
				},
				/Connection reset/,
			],
		] as const) {
			await arrange();
			await rename("Projects");
			happens();

			await run();

			await assertAsBefore(reason);
		}
	});

	it("has failed when its job was cut off, or it waits at an update", async () => {
		for (const [happens, reason] of [
			[() => run(lastJob(), w.ctx(), 2), /cut off/],
			[
				async () =>
					store.runMigration("mail", "20261228110000_end_changes_that_wait"),
				/Remit was updated/,
			],
		] as const) {
			await arrange();
			await rename("Projects");

			await happens();

			await assertAsBefore(reason);
			assert.deepEqual(w.imap.commands("RENAME"), []);
		}
	});

	it("has failed when it could not be queued, and can be asked for again", async () => {
		await arrange();
		w.refuseSends(new Error("queue down"));
		await assert.rejects(rename("Projects"), /queue down/);
		await assertAsBefore(/could not be sent/);
		w.refuseSends(undefined);

		await rename("Projects");
		await run();

		assert.equal((await shown("Projects"))?.[1], MailboxSyncStatus.synced);
	});

	it("is refused while another change of the folder waits", async () => {
		await arrange();
		await rename("Projects");

		await assert.rejects(rename("Jobs"), /rename is in progress/);
		await assert.rejects(erase(), /rename is in progress/);
	});

	it("does nothing when its job comes after a later one", async () => {
		await arrange();
		await rename("Projects");
		const first = lastJob();
		w.imap.failNext.RENAME = imapError("NOPERM", "Permission denied");
		await run(first);
		await setTimeout(2);
		await rename("Jobs");

		await run(first);

		assert.equal(w.imap.commands("RENAME").length, 1);
		await run();
		assert.equal((await shown("Jobs"))?.[0], work.mailboxId);
	});
});

describe("deleting a folder", () => {
	const held = (path: string) =>
		w.imap.messages(path).map(({ messageIdHeader }) => messageIdHeader);

	it("goes with its mail, or moves that mail first", async () => {
		for (const [request, archived] of [
			[{ permanent: true }, 0],
			[{ moveMailTo: "Archive" }, 1],
		] as const) {
			await arrange();
			await erase(request);

			await run();

			assert.equal(w.imap.hasFolder("Work"), false);
			assert.equal(await shown("Work"), null);
			assert.equal(held("Archive").length, archived);
		}
	});

	it("stays with the mail that arrives while it is deleted", async () => {
		for (const [request, taken] of [
			[{ permanent: true }, "EXPUNGE Work 1:1"],
			[{ moveMailTo: "Archive" }, "MOVE Work 1:1 Archive"],
		] as const) {
			for (const moment of ["SELECT Work", taken, "CLOSE Work"]) {
				await arrange();
				await erase(request);
				w.imap.justBefore.set(moment, () => {
					w.imap.deliver("Work", mail("<late@example.com>"));
				});

				await run();

				assert.deepEqual(held("Work"), ["<late@example.com>"], moment);
				assert.equal((await shown("Work"))?.[1], MailboxSyncStatus.synced);
				assert.deepEqual(w.imap.commands("DELETE"), []);
			}
		}
	});

	it("takes no mail that the person did not agree to", async () => {
		await arrange();
		await erase({});

		await run();

		await assertAsBefore(/still holds 1 message/);
		assert.equal(held("Work").length, 1);
	});

	it("takes nothing when the server lists fewer mails than it counts", async () => {
		await arrange();
		await erase();
		const connection = w.imap.connection();
		connection.search = async () => [];
		const pool = w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		}));

		await run(lastJob(), w.ctx({ pool }));

		await assertAsBefore(/did not list all mail/);
		assert.equal(held("Work").length, 1);
	});

	it("takes nothing after an answer that is incomplete or refused", async () => {
		for (const happens of [
			() => {
				w.imap.failNext.EXPUNGE = new Error("Connection reset");
			},
			() => {
				w.imap.refusesStatus.add("Work");
			},
			() => {
				w.imap.failNext.STATUS = new Error("Connection reset");
			},
		]) {
			await arrange();
			await erase();
			happens();

			await run();

			await assertAsBefore(/./);
			assert.equal(held("Work").length, 1);
		}
	});

	it("is over when another program deleted it, and leaves a new folder at its path alone", async () => {
		for (const isTaken of [false, true]) {
			await arrange();
			await erase();
			w.imap.removeFolder("Work");
			if (isTaken) {
				w.imap.addFolder("Work", { uidValidity: 99 });
				w.imap.deliver("Work", mail("<other@example.com>"));
			}

			await run();

			assert.equal(w.imap.hasFolder("Work"), isTaken);
			assert.equal(isTaken ? held("Work").length : 1, 1);
			assert.equal(await shown("Work"), null);
		}
	});

	it("does not move mail twice when the move broke off", async () => {
		await arrange();
		await erase({ moveMailTo: "Archive" });
		w.imap.failNext.MOVE = new MoveBrokenOffError("Work", "Archive");

		await run();

		await assertAsBefore(/stopped halfway/);
	});

	it("waits for mail on its way out or in, because a refused move leaves it here", async () => {
		await arrange();
		const inbox = await w.folder("INBOX2", {
			specialUse: MailboxSpecialUse.Archive,
		});
		const arriving = await w.message(inbox);
		for (const [id, to] of [
			[message.messageId, inbox],
			[arriving.messageId, work],
		] as const) {
			await w.client.moveMails(w.account.accountId, [id], { to: to.mailboxId });
			const move = w.queued().at(-1) as never;

			await assert.rejects(erase(), /still on its way/);

			assert.equal((await shown("Work"))?.[1], MailboxSyncStatus.synced);
			await processEvent(move, w.ctx(), 1);
		}
		await erase();
	});

	it("follows the moves that the app asks for right before it, and loses no mail when it comes first", async () => {
		for (const isFirst of [false, true]) {
			await arrange();
			const target = await w.folder("Kept");
			await w.client.moveMails(w.account.accountId, [message.messageId], {
				to: target.mailboxId,
			});
			const move = w.queued().at(-1) as never;
			await erase({});
			let job = lastJob();

			if (isFirst) {
				await run(job);
				assert.match(`${(await shown("Work"))?.[2]}`, /still holds 1 message/);
			}
			await processEvent(move, w.ctx(), 1);
			if (isFirst) {
				await erase({});
				job = lastJob();
			}
			await run(job);

			assert.equal(w.imap.hasFolder("Work"), false);
			assert.equal(await shown("Work"), null);
			const kept = await w.row(message.messageId);
			assert.equal(kept?.mailboxId, target.mailboxId);
			assert.equal(w.imap.messages("Kept").length, 1);
		}
	});

	it("stays while a mail still has to arrive in it, also when the server has none there", async () => {
		await arrange();
		const target = await w.folder("Target");
		await w.client.moveMails(w.account.accountId, [message.messageId], {
			to: target.mailboxId,
		});
		const move = w.queued().at(-1) as never;
		await w.client.mailboxQueue.deleteMailbox(
			target.mailboxId,
			w.account.accountId,
			{},
		);

		await run();
		assert.match(`${(await shown("Target"))?.[2]}`, /still on its way/);
		await processEvent(move, w.ctx(), 1);

		assert.equal(held("Target").length, 1);
		assert.equal((await w.row(message.messageId))?.mailboxId, target.mailboxId);
	});

	it("erases nothing for a job from before the person chose to move the mail", async () => {
		await arrange();
		await erase({ permanent: true });
		const first = lastJob();
		w.imap.failNext.STATUS = imapError("NOPERM", "Permission denied");
		await run(first);
		await setTimeout(2);
		await erase({ moveMailTo: "Archive" });

		await run(first);

		assert.equal(held("Work").length, 1);
		await run();
		assert.equal(held("Archive").length, 1);
	});
});

describe("a folder sync", () => {
	it("ends a change that got lost after an hour, and not before", async (t) => {
		for (const ask of [() => rename("Projects"), () => erase()]) {
			await arrange();
			await ask();
			await syncFolders();
			assert.notEqual((await shown("Work"))?.[1], MailboxSyncStatus.failed);
			t.mock.timers.enable({
				apis: ["Date"],
				now: Date.now() + LOST_AFTER_MILLIS + 1,
			});

			await syncFolders();

			await assertAsBefore(/cut off/);
			t.mock.timers.reset();
		}
	});

	it("shows a folder again as it is when the person leaves it at that", async () => {
		await arrange();
		await rename("Projects");
		w.imap.failNext.RENAME = imapError("NOPERM", "Permission denied");
		await run();

		await w.client.mailboxQueue.dismissMailboxIntent(
			work.mailboxId,
			w.account.accountId,
		);

		assert.deepEqual(await shown("Work"), [
			work.mailboxId,
			MailboxSyncStatus.synced,
			"",
		]);
	});
});
