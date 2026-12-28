/** A mark that a person sets in another mail app shows in Remit, also where the server has no change counter. */
import assert from "node:assert/strict";
import { after, before as beforeAll, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import { AccountSettingName, MessageSystemFlag } from "@remit/domain-enums";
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
		const { accountConfigId, accountId } = w.account;
		await w.client.accountSetting.upsertOfAccount(w.account, {
			accountConfigId,
			name: composeSettingName(AccountSettingName.AccountSyncFrom, accountId),
			value: { kind: "String", value: new Date(FROM).toISOString() },
		});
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
});
