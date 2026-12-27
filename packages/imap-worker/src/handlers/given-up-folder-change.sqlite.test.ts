import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	loadFolderAppointmentsForAccount,
	writeFolderRoleAppointment,
} from "@remit/backend/folder-role-appointments";
import type { MailboxItem } from "@remit/data-ports";
import { MailboxSyncStatus } from "@remit/domain-enums";
import type {
	MailboxDeleteEvent,
	MailboxRenameEvent,
	MessageMoveEvent,
} from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import {
	processMailboxManagement,
	recordGivenUpChange,
} from "./mailbox-management.js";
import { handleMessageMove } from "./message-move.js";
import { syncMailboxes } from "./sync-mailboxes.js";

/** Without INBOX a sync takes the server for one that is failing. */
const world = async (): Promise<World> => {
	const w = await store.world();
	w.imap.addFolder("INBOX");
	return w;
};

type Change = MailboxRenameEvent | MailboxDeleteEvent;

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const ask = {
	rename: async ({ client, account, queued }: World, mailboxId: string) => {
		const { accountId } = account;
		await client.mailboxQueue.renameMailbox(mailboxId, "Projects", accountId);
		return queued().at(-1) as unknown as Change;
	},
	delete: async ({ client, account, queued }: World, mailboxId: string) => {
		await client.mailboxQueue.deleteMailbox(mailboxId, account.accountId, {
			permanent: true,
		});
		return queued().at(-1) as unknown as Change;
	},
};

const run = (w: World, event: Change, delivery = 1): Promise<void> =>
	processMailboxManagement(event, w.ctx(), delivery, async () => 3);

const folders = async (w: World): Promise<MailboxItem[]> =>
	(await w.client.mailbox.listAllByAccount(w.account.accountId)).sort((a, b) =>
		a.fullPath.localeCompare(b.fullPath),
	);

const folder = async (
	w: World,
	mailboxId: string,
): Promise<MailboxItem | undefined> =>
	(await folders(w)).find((row) => row.mailboxId === mailboxId);

/** A folder sync that was asked for `later` ms from now. */
const sync = (w: World, later = 1000, outlives = 0): Promise<void> => {
	const ctx = w.ctx();
	return syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			eventId: "sync",
			timestamp: Date.now() + later,
			accountId: w.account.accountId,
			explicitRequest: true,
		},
		{ ...ctx, config: { ...ctx.config, folderChangeOutlivesMs: outlives } },
	);
};

for (const [name, request] of Object.entries(ask)) {
	describe(`a ${name} whose job was given up`, () => {
		it("shows as failed with a reason and can be asked for again", async () => {
			const w = await world();
			const { mailboxId } = await w.folder("Work");
			await recordGivenUpChange(w.client, await request(w, mailboxId));

			const failed = await folder(w, mailboxId);
			assert.equal(failed?.syncStatus, MailboxSyncStatus.failed);
			assert.match(failed?.syncFailureReason ?? "", /Try again/);

			await run(w, await request(w, mailboxId));
			assert.equal(w.imap.hasFolder("Work"), false);
		});

		it("leaves the same change alone when it was asked for again since", async (t) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			const w = await world();
			const { mailboxId } = await w.folder("Work");
			const first = await request(w, mailboxId);
			await recordGivenUpChange(w.client, first);
			const second = await request(w, mailboxId);
			const waiting = await folder(w, mailboxId);

			await recordGivenUpChange(w.client, first);

			assert.deepEqual(await folder(w, mailboxId), waiting);
			await run(w, second);
			assert.equal(w.imap.hasFolder("Work"), false);
		});

		it("changes nothing when the folder is gone", async () => {
			const w = await world();
			const { mailboxId } = await w.folder("Work");
			const event = await request(w, mailboxId);
			await w.client.mailbox.delete(w.account.accountId, mailboxId);

			await recordGivenUpChange(w.client, event);

			assert.deepEqual(await folders(w), []);
		});

		it("ends as failed at a folder sync that comes after its job", async () => {
			const w = await world();
			const { mailboxId } = await w.folder("Work");
			await request(w, mailboxId);

			await sync(w);

			const failed = await folder(w, mailboxId);
			assert.equal(failed?.syncStatus, MailboxSyncStatus.failed);
			assert.equal(failed?.fullPath, "Work");
			await run(w, await request(w, mailboxId));
			assert.equal(w.imap.hasFolder("Work"), false);
		});

		for (const { when, later, outlives } of [
			{ when: "the sync was asked for before it", later: -1000, outlives: 0 },
			{ when: "its queue can still have it", later: 1000, outlives: 60_000 },
		]) {
			it(`goes on waiting when ${when}`, async () => {
				const w = await world();
				const { mailboxId } = await w.folder("Work");
				await request(w, mailboxId);
				const waiting = await folder(w, mailboxId);

				await sync(w, later, outlives);

				assert.deepEqual(await folder(w, mailboxId), waiting);
			});
		}
	});
}

describe("an earlier rename job", () => {
	it("does not run in the place of a later one", async () => {
		const w = await world();
		const { mailboxId } = await w.folder("Work");
		const first = await ask.rename(w, mailboxId);
		await recordGivenUpChange(w.client, first);
		const second = await ask.rename(w, mailboxId);

		await run(w, first, 3);
		assert.deepEqual(w.imap.commands("RENAME"), []);

		await run(w, second);
		assert.equal((await folder(w, mailboxId))?.fullPath, "Projects");
	});
});

describe("a folder sync finishes a rename that already happened on the server", () => {
	const states = {
		"still waits": async () => {},
		failed: (w: World, event: Change) => recordGivenUpChange(w.client, event),
	};
	for (const [state, reach] of Object.entries(states)) {
		it(`keeps the folder, its children, its mail and what is bound to it when the rename ${state}`, async () => {
			const w = await world();
			const { accountConfigId, accountId } = w.account;
			const work = await w.folder("Work");
			const child = await w.folder("Work/Clients");
			const mails = [
				await w.message(work),
				await w.unnamedMessage(work),
				await w.message(child),
			];
			const filter = await w.client.filter.create({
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
			const rows = () => Promise.all(mails.map((m) => w.row(m.messageId)));
			const before = await rows();
			const event = await ask.rename(w, work.mailboxId);
			w.imap.renameFolder("Work", "Projects");
			await reach(w, event);

			await sync(w, -1000);
			for (const { mailboxId } of [work, child]) await w.sync(mailboxId);

			assert.deepEqual(
				(await folders(w))
					.filter(({ fullPath }) => !fullPath.startsWith("INBOX"))
					.map((row) => [row.mailboxId, row.fullPath, row.syncStatus]),
				[
					[work.mailboxId, "Projects", MailboxSyncStatus.synced],
					[child.mailboxId, "Projects/Clients", MailboxSyncStatus.synced],
				],
			);
			assert.deepEqual(
				(await rows()).map((row) => [row?.mailboxId, row?.uid, row?.status]),
				before.map((row) => [row?.mailboxId, row?.uid, row?.status]),
			);
			for (const [i, { messageId }] of mails.entries()) {
				const listed = await w.threadRows(messageId);
				assert.deepEqual(
					listed.map(({ mailboxId }) => mailboxId),
					[before[i]?.mailboxId],
				);
			}
			const [kept] = await w.client.filter.listByAccountConfig(accountConfigId);
			assert.deepEqual(
				[kept.actionMailboxId, kept.state],
				[work.mailboxId, filter.state],
			);
			const appointments = await loadFolderAppointmentsForAccount(
				w.client.accountSetting,
				accountConfigId,
				accountId,
			);
			assert.equal(appointments.get("Archive")?.lastKnownPath, "Projects");

			await run(w, event, 2);
			assert.deepEqual(w.imap.commands("RENAME"), []);
		});
	}

	it("moves the folder name at its role, also when the rest of the sync fails", async () => {
		const w = await world();
		const { accountConfigId, accountId } = w.account;
		const { mailboxId } = await w.folder("Work");
		await writeFolderRoleAppointment(
			w.client.accountSetting,
			accountConfigId,
			w.account,
			"Archive",
			mailboxId,
			"Work",
		);
		await ask.rename(w, mailboxId);
		w.imap.renameFolder("Work", "Projects");
		const { connection } = w.imap;
		w.imap.connection = () => {
			const open = connection.call(w.imap);
			const { readMailboxStatus } = open;
			open.readMailboxStatus = async (path) => {
				if (path === "INBOX") throw new Error("Connection reset");
				return readMailboxStatus(path);
			};
			return open;
		};

		await assert.rejects(sync(w), /Connection reset/);

		const appointments = await loadFolderAppointmentsForAccount(
			w.client.accountSetting,
			accountConfigId,
			accountId,
		);
		assert.equal(appointments.get("Archive")?.lastKnownPath, "Projects");
	});

	it("does not when the server still has the folder at its old path", async () => {
		const w = await world();
		const { mailboxId } = await w.folder("Work");
		await recordGivenUpChange(w.client, await ask.rename(w, mailboxId));
		w.imap.addFolder("Projects");
		const { connection } = w.imap;
		w.imap.connection = () => {
			const open = connection.call(w.imap);
			const { listMailboxes } = open;
			open.listMailboxes = async () =>
				(await listMailboxes()).filter(({ fullPath }) => fullPath !== "Work");
			return open;
		};

		await sync(w);

		assert.notEqual((await folder(w, mailboxId))?.fullPath, "Projects");
	});

	it("compares every mail with its row", async () => {
		const w = await world();
		const work = await w.folder("Work", { uidValidity: 5 });
		await w.message(work);
		await recordGivenUpChange(w.client, await ask.rename(w, work.mailboxId));
		w.imap.removeFolder("Work");
		w.imap.addFolder("Projects", { uidValidity: 5 });
		w.imap.deliver("Projects", mail("<plan@example.com>", "Plan"));

		await sync(w);
		for (let round = 0; round < 2; round++) await w.sync(work.mailboxId);

		const rows = await w.client.message.listAllByMailbox(work.mailboxId);
		const [numbered, ...others] = rows.filter(({ uid }) => uid > 0);
		assert.deepEqual(others, []);
		const [listed] = await w.client.threadMessage.findAllByMessageId(
			w.account.accountConfigId,
			numbered.messageId,
		);
		assert.equal(listed.subject, "Plan");
	});

	it("leaves a subfolder where it is when the server still lists it there", async () => {
		const w = await world();
		const work = await w.folder("Work");
		const child = await w.folder("Work/Clients");
		await ask.rename(w, work.mailboxId);
		w.imap.removeFolder("Work");
		w.imap.addFolder("Projects");

		await sync(w);

		assert.equal((await folder(w, work.mailboxId))?.fullPath, "Projects");
		assert.equal((await folder(w, child.mailboxId))?.fullPath, "Work/Clients");
	});

	it("leaves the name to the folder that already has it", async () => {
		const w = await world();
		const work = await w.folder("Work");
		const projects = await w.folder("Projects");
		const event = await ask.rename(w, work.mailboxId);
		w.imap.removeFolder("Work");

		await run(w, event);

		assert.equal(
			(await folder(w, work.mailboxId))?.syncStatus,
			MailboxSyncStatus.failed,
		);
		assert.equal(
			(await folder(w, projects.mailboxId))?.syncStatus,
			MailboxSyncStatus.synced,
		);
		await sync(w);
		assert.deepEqual(
			(await folders(w))
				.filter(({ fullPath }) => !fullPath.startsWith("INBOX"))
				.map((row) => row.mailboxId),
			[projects.mailboxId],
		);
	});
});

describe("a folder sync finishes a delete that already happened on the server", () => {
	it("removes the folder and its mail when the delete still waits", async () => {
		const w = await world();
		const work = await w.folder("Work");
		const { messageId } = await w.message(work);
		await ask.delete(w, work.mailboxId);
		w.imap.removeFolder("Work");

		await sync(w);

		assert.equal(await folder(w, work.mailboxId), undefined);
		assert.equal(await w.row(messageId), undefined);
	});

	it("lists the mail in the folder it was moved to when the delete failed", async () => {
		const w = await world();
		const { accountId } = w.account;
		const archive = await w.folder("Archive");
		const work = await w.folder("Work");
		await w.message(work);
		await w.client.mailboxQueue.deleteMailbox(work.mailboxId, accountId, {
			moveMailTo: "Archive",
		});
		const connection = w.imap.connection();
		await connection.openBox("Work", false);
		await connection.moveOut(["1:1"], "Archive");
		w.imap.removeFolder("Work");
		const event = w.queued().at(-1) as unknown as Change;
		await recordGivenUpChange(w.client, event);

		await sync(w);
		await w.sync(archive.mailboxId);

		assert.equal(await folder(w, work.mailboxId), undefined);
		const [listed] = await w.client.message.listAllByMailbox(archive.mailboxId);
		assert.deepEqual(
			(await w.threadRows(listed.messageId)).map(({ mailboxId }) => mailboxId),
			[archive.mailboxId],
		);
	});

	it("treats a folder as any other once its delete has failed", async () => {
		const w = await world();
		const work = await w.folder("Work");
		const { messageId } = await w.message(work);
		await w.client.message.update(messageId, { category: "newsletter" });
		await recordGivenUpChange(w.client, await ask.delete(w, work.mailboxId));
		w.imap.renameFolder("Work", "Projects");

		await sync(w);
		const projects = (await folders(w)).find(
			({ fullPath }) => fullPath === "Projects",
		);
		assert.ok(projects);
		await w.sync(projects.mailboxId);

		const row = await w.row(messageId);
		assert.deepEqual(
			[row?.mailboxId, row?.category],
			[projects.mailboxId, "newsletter"],
		);
	});

	it("gives back the mail that was on its way out, as for any other folder", async () => {
		const w = await world();
		const { accountConfigId, accountId } = w.account;
		const archive = await w.folder("Archive");
		const work = await w.folder("Work");
		const { messageId } = await w.message(work);
		await w.client.message.update(messageId, { category: "newsletter" });
		await w.client.messageMove.moveMessage(
			accountConfigId,
			messageId,
			archive.mailboxId,
			accountId,
			work.mailboxId,
		);
		await ask.delete(w, work.mailboxId);
		w.imap.renameFolder("Work", "Projects");

		await sync(w);
		const projects = (await folders(w)).find(
			({ fullPath }) => fullPath === "Projects",
		);
		assert.ok(projects);
		await w.sync(projects.mailboxId);

		const row = await w.row(messageId);
		assert.deepEqual(
			[row?.mailboxId, row?.status, row?.category],
			[projects.mailboxId, "active", "newsletter"],
		);
	});

	it("leaves the mail that was on its way in to its move, which gives it back", async () => {
		const w = await world();
		const { accountConfigId, accountId } = w.account;
		const archive = await w.folder("Archive");
		const work = await w.folder("Work");
		const { messageId, uid } = await w.message(archive);
		await w.client.messageMove.moveMessage(
			accountConfigId,
			messageId,
			work.mailboxId,
			accountId,
			archive.mailboxId,
		);
		const move = w.queued().at(-1) as unknown as MessageMoveEvent;
		await ask.delete(w, work.mailboxId);
		w.imap.removeFolder("Work");

		await sync(w);
		await handleMessageMove(move, w.ctx(), 1);

		assert.equal(await folder(w, work.mailboxId), undefined);
		const row = await w.row(messageId);
		assert.deepEqual(
			[row?.mailboxId, row?.uid, row?.status],
			[archive.mailboxId, uid, "active"],
		);
	});
});
