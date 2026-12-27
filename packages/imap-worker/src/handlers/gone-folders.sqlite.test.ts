/**
 * Mail whose folder another mail program deleted, or whose label it removed. The
 * folder's row waits, hidden, until every folder was read and one search has said
 * where that mail is now (#2085).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	MailboxSyncStatus,
	MessageCategory,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { imapError } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { ProcessContext } from "../context.js";
import { emitFrom } from "../emit.js";
import type {
	PlacementMovePushEvent,
	SyncMailboxesEvent,
	SyncMessagesEvent,
} from "../events.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import { requestSearch } from "./departed-message.js";
import { SEARCH_PENDING } from "./gone-folders.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	projects: MailboxItem;
	archive: MailboxItem;
	message: SeededMessage;
	listFolders: (ctx?: ProcessContext) => Promise<void>;
	/** Runs the jobs that wait, at most `most` of them. */
	drain: (most?: number) => Promise<void>;
	/** One sync of the folder list, and all that it puts on the queue. */
	round: () => Promise<void>;
	/** Runs before each search. */
	onSearch: (run: () => void) => void;
	searches: () => PlacementMovePushEvent[];
	hidden: () => Promise<string[]>;
}

/** A mail in Projects with a category and a label, and a server that every folder was read from. */
const arrange = async (): Promise<Arranged> => {
	const w = await store.world();
	const { accountId, accountConfigId } = w.account;
	await w.folder("INBOX");
	const projects = await w.folder("Projects");
	const archive = await w.folder("Archive");
	const message = await w.message(projects);
	const { messageId } = message;
	await w.client.message.update(messageId, {
		category: MessageCategory.newsletter,
	});
	const { labelId } = await w.client.label.create({
		accountConfigId,
		name: "Bills",
	});
	await w.client.messageLabel.apply({ accountConfigId, messageId, labelId });
	let at = 0;
	let beforeSearch = () => {};
	const drain = async (most = Number.POSITIVE_INFINITY): Promise<void> => {
		for (let ran = 0; ran < most && at < w.queued().length; ran += 1, at += 1) {
			const event = w.queued()[at] as { type: string };
			if (event.type === "SYNC_MESSAGES") {
				await syncMessages(event as SyncMessagesEvent, w.ctx());
			} else if (event.type === "PLACEMENT_MOVE_PUSH") {
				// A search stands in for the jobs that were sent in an earlier millisecond.
				await setTimeout(2);
				beforeSearch();
				await handlePlacementMovePush(
					event as PlacementMovePushEvent,
					w.ctx(),
					1,
				);
			}
		}
	};
	const listFolders = async (ctx = w.ctx()): Promise<void> => {
		const event: SyncMailboxesEvent = {
			type: "SYNC_MAILBOXES",
			explicitRequest: true,
			eventId: "folder sync",
			timestamp: Date.now(),
			accountId,
		};
		await syncMailboxes(event, ctx);
	};
	const round = async (): Promise<void> => {
		await listFolders();
		await drain();
	};
	await round();
	return {
		w,
		projects,
		archive,
		message,
		listFolders,
		drain,
		round,
		onSearch: (run) => {
			beforeSearch = run;
		},
		searches: () =>
			w
				.queued()
				.filter(
					({ type, departedFrom, soughtBefore }) =>
						type === "PLACEMENT_MOVE_PUSH" &&
						departedFrom === projects.mailboxId &&
						!soughtBefore,
				) as never,
		hidden: async () =>
			(
				await w.client.mailbox.findBySyncStatus(
					accountId,
					MailboxSyncStatus.gone,
				)
			).map(({ mailboxId }) => mailboxId),
	};
};

/** Where the mail stands, with what a person gave it. */
const kept = async ({ w }: Arranged, { messageId }: SeededMessage) => {
	const row = await w.row(messageId);
	return (
		row && {
			mailboxId: row.mailboxId,
			uid: row.uid,
			category: row.category,
			labels: (await w.client.messageLabel.listByMessageId(messageId)).length,
		}
	);
};

describe("a folder that another mail program deleted", () => {
	it("hands its mail over with category and label to the folder that has it", async () => {
		const a = await arrange();
		const { w, projects, archive, message } = a;
		const lost = await w.message(projects);
		w.imap.removeFolder("Projects");
		// It gets there after every folder was read, so only the search can find it.
		let uid = 0;
		a.onSearch(() => {
			uid ||= w.imap.deliver("Archive", mail(message.messageIdHeader));
		});

		await a.round();
		assert.deepEqual(a.searches(), [], "the other folders are read first");
		assert.deepEqual(await a.hidden(), [projects.mailboxId]);
		await a.round();
		assert.equal(a.searches().length, 1);
		await a.round();

		assert.deepEqual(await kept(a, message), {
			mailboxId: archive.mailboxId,
			uid,
			category: MessageCategory.newsletter,
			labels: 1,
		});
		assert.equal(await w.row(lost.messageId), undefined, "no folder has it");
		assert.deepEqual(await a.hidden(), [], "the folder's row goes last");
		assert.equal(a.searches().length, 1);
	});

	for (const isDeleted of [false, true]) {
		it(`gives the labels of a mail ${isDeleted ? "that the person deleted " : ""}to the copy that another folder listed before`, async () => {
			const a = await arrange();
			const { w, archive, message } = a;
			w.imap.deliver("Archive", mail(message.messageIdHeader));
			await w.sync(archive.mailboxId);
			const [copy] = await w.client.message.listAllByMailbox(archive.mailboxId);
			if (isDeleted) {
				await w.client.message.transitionPlacement(
					message.messageId,
					{ status: "active" },
					{
						syncStatus: MessageSyncStatus.failed,
						abandonedMutation: MessageMutation.delete,
					},
				);
			}
			w.imap.removeFolder("Projects");

			for (let rounds = 0; rounds < 4; rounds += 1) await a.round();

			assert.equal(
				(await w.client.messageLabel.listByMessageId(copy.messageId)).length,
				1,
			);
			assert.equal(await w.row(message.messageId), undefined);
			assert.deepEqual(await a.hidden(), []);
			assert.equal(a.searches().length, 1);
		});
	}

	it("is not searched for when it was renamed, since the sync of the new folder takes its mail", async () => {
		const a = await arrange();
		const { w, projects, message } = a;
		w.imap.renameFolder("Projects", "Clients");

		for (let rounds = 0; rounds < 3; rounds += 1) await a.round();

		const clients = await w.client.mailbox.findByPath(
			w.account.accountId,
			"Clients",
		);
		assert.ok(clients);
		assert.notEqual(clients.mailboxId, projects.mailboxId);
		assert.deepEqual(await kept(a, message), {
			mailboxId: clients.mailboxId,
			uid: message.uid,
			category: MessageCategory.newsletter,
			labels: 1,
		});
		assert.deepEqual(a.searches(), []);
		assert.deepEqual(await a.hidden(), []);
	});

	it("waits with the search until each new folder was read in full", async () => {
		const a = await arrange();
		const { w, projects, message } = a;
		const lost = await w.message(projects);
		w.imap.addFolder("Clients");
		for (let mails = 0; mails < 600; mails += 1) {
			w.imap.deliver("Clients", mail(`<${mails}@example.com>`));
		}
		w.imap.removeFolder("Projects");
		await a.listFolders();
		await a.listFolders();
		await a.drain(1);
		await a.listFolders();
		assert.deepEqual(a.searches(), []);
		assert.ok(await w.row(message.messageId));

		await a.drain();
		for (let rounds = 0; rounds < 2; rounds += 1) await a.round();
		assert.equal(a.searches().length, 1);
		assert.equal(await w.row(lost.messageId), undefined);
		assert.deepEqual(await a.hidden(), []);
	});

	it("keeps a mail in doubt with the folder's row, hidden, and asks for no second search", async () => {
		const a = await arrange();
		const { w, projects, message } = a;
		const { accountId } = w.account;
		w.imap.removeFolder("Projects");
		// A folder that can't be asked may be the one that has it.
		a.onSearch(() => {
			w.imap.failNext.EXAMINE = imapError("NOPERM", "Not allowed");
		});

		for (let rounds = 0; rounds < 4; rounds += 1) await a.round();

		assert.equal(a.searches().length, 1);
		assert.ok(await w.row(message.messageId));
		assert.deepEqual(await a.hidden(), [projects.mailboxId]);
		assert.equal(
			await w.client.mailbox.findByPath(accountId, "Projects"),
			null,
		);
		assert.ok(
			(await w.client.mailbox.listAllByAccount(accountId)).every(
				({ mailboxId }) => mailboxId !== projects.mailboxId,
			),
		);

		// A sync that sees the mail later still takes the row along.
		w.imap.addFolder("Projects", { uidValidity: 9 });
		const uid = w.imap.deliver("Projects", mail(message.messageIdHeader));
		await a.round();
		await a.round();
		const again = await w.client.mailbox.findByPath(accountId, "Projects");
		assert.ok(again);
		assert.deepEqual(await kept(a, message), {
			mailboxId: again.mailboxId,
			uid,
			category: MessageCategory.newsletter,
			labels: 1,
		});
		assert.deepEqual(await a.hidden(), []);
	});

	it("asks again for the rest when more mail turns up than one search takes along", async () => {
		const a = await arrange();
		const { w, projects, archive } = a;
		const { accountId } = w.account;
		const moved = Array.from({ length: 301 }, (_, n) =>
			mail(`<${n}@example.com>`),
		);
		for (const raw of moved) w.imap.deliver("Projects", raw);
		await a.round();
		w.imap.removeFolder("Projects");
		a.onSearch(() => {
			if (w.imap.uids("Archive").length > 0) return;
			for (const raw of moved) w.imap.deliver("Archive", raw);
		});

		for (let rounds = 0; rounds < 3; rounds += 1) await a.round();

		assert.equal(a.searches().length, 2);
		assert.equal(
			(await w.client.message.listAllByMailbox(archive.mailboxId)).length,
			moved.length,
		);
		assert.deepEqual(
			await w.client.message.listAllByMailbox(projects.mailboxId),
			[],
		);
		assert.deepEqual(await a.hidden(), []);
		assert.deepEqual(await w.client.mailboxLock.listByAccount(accountId), []);
	});

	it("asks for the next search only when this one wrote on a row, also on one that stays", async () => {
		const a = await arrange();
		const { w, projects, archive, message } = a;
		const { accountConfigId } = w.account;
		w.imap.expunge("Projects", message.uid);
		// Nothing shows that a copy is the same mail, so each row keeps its label.
		for (let n = 0; n < 301; n += 1) {
			const raw = unnamedMail()
				.toString()
				.replace(/Date: .*/, `Date: ${new Date(n * 60_000).toUTCString()}`);
			w.imap.deliver("Projects", Buffer.from(raw));
			w.imap.deliver("Archive", Buffer.from(raw));
		}
		await a.round();
		const mails = await w.client.message.listAllByMailbox(projects.mailboxId);
		const { labelId } = await w.client.label.create({
			accountConfigId,
			name: "Taxes",
		});
		for (const { messageId } of mails) {
			await w.client.messageLabel.apply({
				accountConfigId,
				messageId,
				labelId,
			});
		}
		const copies = await w.client.message.listAllByMailbox(archive.mailboxId);
		const markCopies = async (status: MessageItem["status"]) => {
			for (const { messageId } of copies) {
				await w.client.message.transitionPlacement(messageId, {}, { status });
			}
		};
		w.imap.removeFolder("Projects");
		await a.round();
		await a.listFolders();
		const asked = a.searches();
		const lastTry = () =>
			handlePlacementMovePush(
				asked[asked.length - 1],
				w.ctx(),
				w.ctx().config.attempts.placementMove,
			);

		await markCopies(MessageStatus.deleting);
		await lastTry();
		assert.equal(a.searches().length, asked.length, "no row got an answer");

		await markCopies(MessageStatus.active);
		await lastTry();
		assert.equal(a.searches().length, asked.length + 1, "300 stay in doubt");
	});

	it("searches for a filing that was given back right before the folder was hidden", async () => {
		const a = await arrange();
		const { w, message } = a;
		await w.client.message.transitionPlacement(
			message.messageId,
			{ status: "active" },
			{
				syncStatus: MessageSyncStatus.failed,
				abandonedMutation: MessageMutation.none,
			},
		);
		w.imap.removeFolder("Projects");
		await a.round();
		await requestSearch(emitFrom(w.ctx()), w.account, message.messageId);
		await a.drain();

		await a.round();
		await a.round();

		assert.equal(await w.row(message.messageId), undefined);
		assert.deepEqual(await a.hidden(), []);
	});

	it("starts no second search while part of a second look still waits", async () => {
		const a = await arrange();
		const { w, projects, message } = a;
		const { accountId } = w.account;
		const { mailboxId } = projects;
		const other = await w.message(projects);
		w.imap.removeFolder("Projects");
		await a.round();
		await w.client.mailboxLock.tryAcquireLock(
			mailboxId,
			SEARCH_PENDING,
			accountId,
			mailboxId,
			60,
		);
		const lookAgain = ({ messageId, uid }: SeededMessage) =>
			handlePlacementMovePush(
				{
					type: "PLACEMENT_MOVE_PUSH",
					eventId: "second look",
					timestamp: Date.now(),
					accountId,
					accountConfigId: w.account.accountConfigId,
					messageId,
					departedFrom: mailboxId,
					soughtBefore: [{ messageId, uid }],
				},
				w.ctx(),
				2,
			);

		await lookAgain(message);
		assert.equal(await w.row(message.messageId), undefined);
		await a.round();
		assert.deepEqual(a.searches(), []);

		await lookAgain(other);
		await a.round();
		assert.deepEqual(await a.hidden(), []);
	});

	it("asks for no search while a host has it off, and asks as soon as it is on", async () => {
		const a = await arrange();
		const { w, projects } = a;
		const ctx = w.ctx();
		w.imap.removeFolder("Projects");
		for (let rounds = 0; rounds < 3; rounds += 1) {
			await a.listFolders({
				...ctx,
				config: { ...ctx.config, isDepartedMailSearched: false },
			});
		}
		assert.deepEqual(a.searches(), []);
		assert.deepEqual(await a.hidden(), [projects.mailboxId]);

		await a.round();
		assert.equal(a.searches().length, 1);
		await a.round();
		assert.deepEqual(await a.hidden(), []);
	});

	it("asks again after a search that never ended, also where a lock stays until its release", async () => {
		const a = await arrange();
		const { w, projects } = a;
		const { mailboxId } = projects;
		w.imap.removeFolder("Projects");
		await a.round();
		const { mailboxLock } = w.client;
		await mailboxLock.tryAcquireLock(
			mailboxId,
			SEARCH_PENDING,
			w.account.accountId,
			mailboxId,
			-60,
		);
		const keepsLocks = new Proxy(mailboxLock, {
			get: (target, key) => {
				if (key === "tryAcquireLock") {
					return async (...lock: Parameters<typeof target.tryAcquireLock>) =>
						!(await target.get(lock[2], lock[0], lock[1])) &&
						target.tryAcquireLock(...lock);
				}
				const own = Reflect.get(target, key);
				return typeof own === "function" ? own.bind(target) : own;
			},
		});

		await a.listFolders(
			w.ctx({ client: { ...w.client, mailboxLock: keepsLocks } }),
		);

		assert.equal(a.searches().length, 1);
	});
});
