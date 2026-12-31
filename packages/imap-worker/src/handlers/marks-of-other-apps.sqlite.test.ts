/** A mark that a person sets in another mail app shows in Remit, also where the server has no change counter. */
import assert from "node:assert/strict";
import { after, before as beforeAll, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { MessageSystemFlag } from "@remit/domain-enums";
import { saveSyncFrom } from "@remit/mailbox-service";
import type { ProcessContext } from "../context.js";
import type { FlagPushEvent } from "../events.js";
import { mail, openStore, type World } from "../test-helpers/test-world.js";
import { handleFlagPush } from "./flag-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

beforeAll(async () => {
	store = await openStore();
});

after(() => store.close());

const askFolders = (w: World): Promise<void> =>
	syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			explicitRequest: true,
			eventId: "folder sync",
			timestamp: Date.now(),
			accountId: w.account.accountId,
		},
		w.ctx(),
	);

/** One sync of the folder list, and all rounds that it asks for. */
const syncFolders = async (w: World): Promise<void> => {
	await askFolders(w);
	await w.syncQueued();
};

const rounds = (w: World) =>
	w.queued().filter(({ type }) => type === "SYNC_MESSAGES");

const setMarks = (
	{ client, account }: World,
	messageId: string,
	marks: { isRead?: boolean; isStarred?: boolean },
) =>
	client.flagQueue.updateFlags(
		account.accountConfigId,
		messageId,
		account.accountId,
		marks,
	);

const pushMarks = async (w: World): Promise<void> => {
	const { accountId } = w.account;
	for (const { messageId, flagName } of await w.client.flagPush.listByAccountId(
		accountId,
	)) {
		const event = { type: "FLAG_PUSH", accountId, messageId, flagName };
		await handleFlagPush(event as FlagPushEvent, w.ctx(), 1);
	}
};

/** The same port, with something that happens just before the first call of `method`. */
const before = <T extends object>(
	port: T,
	method: keyof T,
	happens: () => Promise<void>,
): T => {
	let hasHappened = false;
	return new Proxy(port, {
		get: (target, key) => {
			const member = Reflect.get(target, key);
			if (typeof member !== "function") return member;
			return async (...args: unknown[]) => {
				if (key === method && !hasHappened) {
					hasHappened = true;
					await happens();
				}
				return Reflect.apply(member, target, args);
			};
		},
	});
};

/** One round of the folder. */
const syncWith = (
	w: World,
	{ mailboxId }: MailboxItem,
	client: ProcessContext["client"],
): Promise<void> =>
	syncMessages(
		{
			type: "SYNC_MESSAGES",
			eventId: "round",
			timestamp: Date.now(),
			accountId: w.account.accountId,
			mailboxId,
		},
		w.ctx({ client }),
	);

/** More mail in the inbox, which Remit then has too. */
const deliverMany = async (
	w: World,
	count: number,
	internalDate: Date,
): Promise<void> => {
	for (let n = 0; n < count; n += 1) {
		w.imap.deliver("INBOX", mail(`<many-${n}@example.com>`), { internalDate });
	}
	await syncFolders(w);
};

const withoutCounter = async () => {
	const w = await store.world();
	w.imap.condstore = false;
	const inbox = await w.folder("INBOX");
	const message = await w.message(inbox);
	const beside = await w.message(inbox);
	await syncFolders(w);
	return { w, inbox, message, beside };
};

const shown = async (w: World, messageId: string) => {
	const [listing] = await w.client.threadMessage.findAllByMessageId(
		w.account.accountConfigId,
		messageId,
	);
	const flags = await w.client.messageFlag.getFlags(messageId);
	return {
		isRead: listing?.isRead,
		hasStars: listing?.hasStars,
		star: listing?.star,
		flags: flags.map(({ flagName }) => flagName).sort(),
	};
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FROM = Date.now() - 30 * DAY;

const PLAIN = { isRead: false, hasStars: false, star: "none", flags: [] };

for (const condstore of [true, false]) {
	describe(`a mark set in another mail app, ${condstore ? "with" : "without"} a change counter`, () => {
		it("read, unread, star on and star off show after the next sync", async () => {
			const w = await store.world();
			w.imap.condstore = condstore;
			const inbox = await w.folder("INBOX");
			const { uid, messageId } = await w.message(inbox);
			await w.message(inbox);
			await syncFolders(w);
			assert.deepEqual(await shown(w, messageId), PLAIN);

			w.imap.store("INBOX", [uid], ["\\Seen"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).isRead, true, "read");

			w.imap.store("INBOX", [uid], ["\\Seen", "\\Flagged"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).hasStars, true, "star on");

			w.imap.store("INBOX", [uid], ["\\Seen"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).hasStars, false, "star off");

			w.imap.store("INBOX", [uid], []);
			await syncFolders(w);
			assert.deepEqual(await shown(w, messageId), PLAIN);
			assert.deepEqual(w.imap.commands("STORE"), []);
		});
	});
}

describe("a server without a change counter", () => {
	it("shows one mail that was read and another that became unread, with the same count", async () => {
		const { w, message, beside } = await withoutCounter();
		w.imap.store("INBOX", [message.uid], ["\\Seen"]);
		await syncFolders(w);

		w.imap.store("INBOX", [message.uid], []);
		w.imap.store("INBOX", [beside.uid], ["\\Seen"]);
		await syncFolders(w);

		assert.equal((await shown(w, message.messageId)).isRead, false);
		assert.equal((await shown(w, beside.messageId)).isRead, true);
	});

	it("is only asked for its unread and starred mails while no mark changed", async () => {
		const { w } = await withoutCounter();
		w.imap.log.length = 0;

		await askFolders(w);

		assert.deepEqual(
			w.imap.log.filter((line) => line.includes("INBOX")),
			[
				"STATUS INBOX",
				"EXAMINE INBOX",
				'SEARCH INBOX ["UNSEEN"]',
				'SEARCH INBOX ["FLAGGED"]',
			],
		);
		assert.deepEqual(rounds(w), []);
	});

	it("shows a mark in the same sync when the connection drops during the look", async () => {
		const { w, message } = await withoutCounter();
		let isRead = false;
		for (const [verb, detail] of [
			["SEARCH", '["UNSEEN"]'],
			["SEARCH", '["FLAGGED"]'],
			["FETCH", `${message.uid} FLAGS`],
		] as const) {
			isRead = !isRead;
			w.imap.store("INBOX", [message.uid], isRead ? ["\\Seen"] : []);
			const { drops } = w.imap;
			w.imap.justBefore.set(`${verb} INBOX ${detail}`, () => {
				w.imap.dropNext.add(verb);
			});

			await syncFolders(w);

			assert.equal(w.imap.drops, drops + 1, detail);
			assert.equal((await shown(w, message.messageId)).isRead, isRead, detail);
		}
	});

	it("doesn't undo a mark of the person that still waits, and the rest comes in", async () => {
		const { w, message, beside } = await withoutCounter();
		await setMarks(w, message.messageId, { isRead: true });
		w.imap.store("INBOX", [beside.uid], ["\\Flagged"]);

		await syncFolders(w);

		assert.equal((await shown(w, message.messageId)).isRead, true);
		assert.equal((await shown(w, beside.messageId)).hasStars, true);
		await pushMarks(w);
		assert.deepEqual(w.imap.flagsOf("INBOX", message.uid), ["\\Seen"]);
	});

	it("doesn't undo a mark that the server took after the round read the flags", async () => {
		const { w, inbox, message } = await withoutCounter();
		await setMarks(w, message.messageId, { isRead: true });
		const { client } = w;
		const flagPush = before(client.flagPush, "find", () => pushMarks(w));

		await syncWith(w, inbox, { ...client, flagPush });

		assert.equal((await shown(w, message.messageId)).isRead, true);
	});

	it("doesn't undo a mark that the person set and the server took after the round read the flags", async () => {
		const { w, inbox, message } = await withoutCounter();
		const { messageId, uid } = message;
		w.imap.store("INBOX", [uid], ["\\Flagged"]);
		const { client } = w;
		const messages = before(client.message, "saveServerFlags", async () => {
			await setMarks(w, messageId, { isRead: true });
			await pushMarks(w);
		});

		await syncWith(w, inbox, { ...client, message: messages });

		const { isRead, flags } = await shown(w, messageId);
		assert.deepEqual({ isRead, flags }, { isRead: true, flags: ["\\Seen"] });
		await syncFolders(w);
		assert.deepEqual(await shown(w, messageId), {
			isRead: true,
			hasStars: true,
			star: "yellow",
			flags: ["\\Flagged", "\\Seen"],
		});
	});

	it("shows a mark that the server took although its answer got lost", async () => {
		const { w, message } = await withoutCounter();
		const { messageId, uid } = message;
		await setMarks(w, messageId, { isRead: true });
		w.imap.store("INBOX", [uid], ["\\Seen"]);
		// A round comes in between, and leaves the mark that waits alone.
		await syncFolders(w);
		const change = await w.client.flagPush.find(
			messageId,
			MessageSystemFlag.Seen,
		);
		assert.ok(change);
		await w.client.flagQueue.putBack(change);
		assert.equal((await shown(w, messageId)).isRead, false);

		await syncFolders(w);

		assert.equal((await shown(w, messageId)).isRead, true);
	});

	it("isn't read again and again for older mail that the account leaves out", async () => {
		const { w, message } = await withoutCounter();
		await saveSyncFrom(w.client, w.account, new Date(FROM).toISOString());
		for (const internalDate of [
			new Date(FROM - HOUR),
			new Date(FROM - 90 * DAY),
		]) {
			w.imap.deliver("INBOX", mail(`<${internalDate.getTime()}@example.com>`), {
				internalDate,
				flags: ["\\Flagged"],
			});
		}
		await syncFolders(w);
		await syncFolders(w);

		await askFolders(w);
		assert.deepEqual(rounds(w), []);

		w.imap.store("INBOX", [message.uid], ["\\Seen"]);
		await syncFolders(w);
		assert.equal((await shown(w, message.messageId)).isRead, true);
		await askFolders(w);
		assert.deepEqual(rounds(w), []);
	});

	it("takes over the newest marks first when a whole folder was read, and comes to rest", async () => {
		const { w, inbox, message } = await withoutCounter();
		await deliverMany(w, 502, new Date());
		const newest = w.imap.uids("INBOX").at(-1) ?? 0;
		w.imap.store("INBOX", w.imap.uids("INBOX"), ["\\Seen"]);

		await syncWith(w, inbox, w.client);

		const { accountConfigId } = w.account;
		const unread = () =>
			w.client.message.listUnreadUids(accountConfigId, inbox.mailboxId);
		const left = await unread();
		assert.equal(left.length, 4);
		assert.ok(left.includes(message.uid));
		assert.ok(!left.includes(newest));

		await syncFolders(w);
		assert.deepEqual(await unread(), []);
		await askFolders(w);
		assert.deepEqual(rounds(w), []);
	});

	it("lets go of very much older unread mail after a later day was chosen", async () => {
		const { w, inbox } = await withoutCounter();
		await deliverMany(w, 501, new Date(FROM - 90 * DAY));
		await saveSyncFrom(w.client, w.account, new Date(FROM).toISOString());

		await syncFolders(w);

		const rows = await w.client.message.listAllByMailbox(inbox.mailboxId);
		assert.equal(rows.length, 2);
	});

	it("goes on with a mail that has no UID after a renumbering", async () => {
		const { w, inbox, message, beside } = await withoutCounter();
		const { messageId, uid } = message;
		await setMarks(w, messageId, { isStarred: true });
		await pushMarks(w);
		await w.client.message.renumberUids(inbox.mailboxId, [
			{ messageId, uid, newUid: 0 },
		]);
		w.imap.store("INBOX", [beside.uid], ["\\Seen"]);

		await syncFolders(w);

		assert.equal((await shown(w, beside.messageId)).isRead, true);
	});

	it("puts no mark on another mail when the folder is renumbered during a round", async () => {
		const { w, inbox, message, beside } = await withoutCounter();
		const last = await w.message(inbox);
		w.imap.store("INBOX", [last.uid], ["\\Flagged"]);
		w.imap.expunge("INBOX", message.uid);
		w.imap.justBefore.set('SEARCH INBOX ["ALL"]', () => {
			w.imap.renumber("INBOX", 8);
			assert.deepEqual(w.imap.flagsOf("INBOX", beside.uid), ["\\Flagged"]);
		});

		await syncWith(w, inbox, w.client);
		assert.equal((await shown(w, beside.messageId)).hasStars, false);

		for (let n = 0; n < 3; n += 1) await syncFolders(w);
		assert.equal((await shown(w, beside.messageId)).hasStars, false);
		assert.equal((await shown(w, last.messageId)).hasStars, true);
	});
});
