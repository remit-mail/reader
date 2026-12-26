/**
 * The two pushes body sync leaves behind: a placement move (Junk, a filter's
 * folder) and a flag (auto-mark-read). They ride different queues, so either
 * can reach the server first, and the flag must never land on the uid of a
 * move that has not settled (#496).
 */
import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { handlers } from "@remit/backend/handlers";
import type { MailboxItem } from "@remit/data-ports";
import {
	ConnectionState,
	MailboxCursorState,
	MailboxSpecialUse,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import { PlacementMoveService } from "@remit/mailbox-service";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type { FlagPushEvent, PlacementMovePushEvent } from "../events.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
	type World,
} from "../test-helpers/test-world.js";
import type { ConnectionStateValue } from "../with-oauth-lifecycle.js";
import { FLAG_PUSH_TIME_LIMIT_MS, handleFlagPush } from "./flag-push.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";

const SEEN = "\\Seen";
const FLAGGED = "\\Flagged";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	junk: MailboxItem;
	message: SeededMessage;
	placement: PlacementMoveService;
}

const arrange = async (
	options: { unnamed?: boolean; messageIdHeader?: string } = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const junk = await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
	const message = options.unnamed
		? await w.unnamedMessage(inbox)
		: await w.message(inbox, { messageIdHeader: options.messageIdHeader });
	const placement = new PlacementMoveService({
		messageService: w.client.message,
		markerService: w.client.placementMove,
		addressService: w.client.address,
		mailboxSpecialUseService: w.client.mailboxSpecialUse,
		mailboxService: w.client.mailbox,
		queue: w.client.queues.messageManagement,
	});
	return { w, inbox, junk, message, placement };
};

const queuedOf = <T>(w: World, type: string): T => {
	const event = w
		.queued()
		.filter((body) => body.type === type)
		.at(-1) as T | undefined;
	assert.ok(event, `a ${type} was enqueued`);
	return event;
};

const markAsRead = async (a: Arranged): Promise<FlagPushEvent> => {
	await a.w.client.flagQueue.markAsRead(
		a.w.account.accountConfigId,
		a.message.messageId,
		a.w.account.accountId,
	);
	return queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH");
};

const moveToJunk = async (a: Arranged): Promise<PlacementMovePushEvent> => {
	await a.placement.moveMessage(
		a.w.account.accountConfigId,
		a.message.messageId,
		a.junk.mailboxId,
		a.w.account.accountId,
		a.inbox.mailboxId,
	);
	return queuedOf<PlacementMovePushEvent>(a.w, "PLACEMENT_MOVE_PUSH");
};

/** Two calls make the same move, and the second one gets the row first. */
const moveToJunkOvertaken = async (
	a: Arranged,
	beforeOvertakenSends: (
		winner: PlacementMovePushEvent,
	) => Promise<void> = async () => {},
): Promise<PlacementMovePushEvent[]> => {
	const { message, queues } = a.w.client;
	beforeNext(message, "transitionPlacement", async () => {
		const winner = await moveToJunk(a);
		beforeNext(queues.messageManagement, "send", () =>
			beforeOvertakenSends(winner),
		);
	});
	await moveToJunk(a);
	return a.w
		.queued()
		.filter(
			(body) => body.type === "PLACEMENT_MOVE_PUSH",
		) as unknown as PlacementMovePushEvent[];
};

const assertMovedOnce = async (a: Arranged): Promise<void> => {
	const { messageId, messageIdHeader } = a.message;
	const junkUids = a.w.imap.uids("Junk", messageIdHeader);
	assert.equal(junkUids.length, 1);
	assert.deepEqual(a.w.imap.uids("INBOX", messageIdHeader), []);
	const row = await a.w.row(messageId);
	assert.equal(row?.mailboxId, a.junk.mailboxId);
	assert.equal(row?.uid, junkUids[0]);
	assert.equal(row?.status, MessageStatus.active);
	assert.equal(await a.w.client.placementMove.find(messageId), null);
};

const pushFlag = (a: Arranged, event: FlagPushEvent, receiveCount = 1) =>
	handleFlagPush(event, a.w.ctx(), receiveCount);

const pushMove = (
	a: Arranged,
	event: PlacementMovePushEvent,
	receiveCount = 1,
) => handlePlacementMovePush(event, a.w.ctx(), receiveCount);

const pushesOf = (a: Arranged): number =>
	a.w.queued().filter((body) => body.type === "PLACEMENT_MOVE_PUSH").length;

const seenOnServer = (a: Arranged, path: string): boolean[] =>
	a.w.imap
		.messages(path)
		.filter((m) => m.messageIdHeader === a.message.messageIdHeader)
		.map((m) => m.flags.includes(SEEN));

const star = (a: Arranged) =>
	a.w.client.flagQueue.updateFlags(
		a.w.account.accountConfigId,
		a.message.messageId,
		a.w.account.accountId,
		{ isStarred: true },
	);

/** Whether the next sync round sends the change again. */
const isOwed = async (a: Arranged): Promise<boolean> =>
	(
		await a.w.client.flagPush.listUnqueuedByAccountId(a.w.account.accountId, 0)
	).some((marker) => marker.messageId === a.message.messageId);

const shown = async (a: Arranged) => {
	const { accountConfigId, accountId } = a.w.account;
	const { messageId } = a.message;
	const row = await a.w.client.threadMessage.findByMessageId(
		accountConfigId,
		messageId,
	);
	return {
		isRead: row?.isRead,
		hasStars: row?.hasStars,
		star: row?.star,
		flags: (await a.w.client.messageFlag.getFlags(messageId)).map(
			(flag) => flag.flagName,
		),
		owed: (await a.w.client.flagPush.listByAccountId(accountId)).length,
	};
};

const undoneAt = ({ w }: Arranged): Promise<number | undefined> => w.undoneAt();

describe("a flag push", () => {
	it("stores the flag on the server and clears its marker", async () => {
		const a = await arrange();
		const event = await markAsRead(a);

		await pushFlag(a, event);

		assert.deepEqual(seenOnServer(a, "INBOX"), [true]);
		assert.equal(
			await a.w.client.flagPush.find(a.message.messageId, SEEN),
			null,
		);
	});

	it("waits while the message's placement move has not settled", async () => {
		const a = await arrange();
		await moveToJunk(a);
		const event = await markAsRead(a);

		await pushFlag(a, event);

		assert.ok(await isOwed(a));
		assert.deepEqual(seenOnServer(a, "INBOX"), [false]);
	});

	it("lands on the moved message once the placement move has settled", async () => {
		const a = await arrange();
		const move = await moveToJunk(a);
		const flag = await markAsRead(a);
		await pushFlag(a, flag);

		await pushMove(a, move);
		await pushFlag(a, flag);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		assert.deepEqual(seenOnServer(a, "Junk"), [true]);
		assert.equal(
			await a.w.client.flagPush.find(a.message.messageId, SEEN),
			null,
		);
	});

	it("drops the marker without connecting when the mailbox was deleted", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inbox.mailboxId);

		await pushFlag(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.flagPush.find(a.message.messageId, SEEN),
			null,
		);
	});

	it("drops the marker without connecting when the message row is gone", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		await a.w.client.message.delete(a.message.messageId, "MayReturn");

		await pushFlag(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.flagPush.find(a.message.messageId, SEEN),
			null,
		);
	});

	it("keeps the marker and stores nothing while the cursor is rebuilding", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await pushFlag(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.ok(await isOwed(a));
	});

	it("stores nothing when the mailbox's UIDVALIDITY changed under it", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		a.w.imap.setUidValidity("INBOX", 2);

		await pushFlag(a, event);

		assert.deepEqual(a.w.imap.commands("STORE"), []);
		assert.ok(await isOwed(a));
	});

	// The rebuild renumbers the row between the two reads of this push.
	it("waits when a rebuild gave the message another UID while the push was read", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const readMailbox = a.w.client.mailbox.get.bind(a.w.client.mailbox);
		const mailbox = Object.assign(Object.create(a.w.client.mailbox), {
			get: async (accountId: string, mailboxId: string) => {
				await a.w.client.message.renumberUids(mailboxId, [
					{ messageId: a.message.messageId, uid: a.message.uid, newUid: 9 },
				]);
				return readMailbox(accountId, mailboxId);
			},
		});
		const ctx = a.w.ctx();

		await handleFlagPush(
			event,
			{ ...ctx, client: { ...ctx.client, mailbox } },
			1,
		);

		assert.deepEqual(a.w.imap.commands("STORE"), []);
		assert.ok(await isOwed(a));
	});

	it("ends without a retry when the mail is erased while its push is read", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		beforeNext(a.w.client.mailbox, "get", () =>
			a.w.client.message.delete(a.message.messageId, "MayReturn"),
		);

		await pushFlag(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.flagPush.find(a.message.messageId, SEEN),
			null,
		);
	});

	it("keeps the marker when its last attempt finds the mail moved, and stores the flag there", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const { messageId, messageIdHeader } = a.message;
		a.w.imap.failNext.STORE = new Error("Connection reset");
		a.w.imap.expunge("INBOX", a.message.uid);
		a.w.imap.deliver("Junk", mail(messageIdHeader));
		const [junkUid] = a.w.imap.uids("Junk", messageIdHeader);
		beforeNext(a.w.client.message, "deleteIfPlacement", () =>
			a.w.client.message.transitionPlacement(
				messageId,
				{ uid: a.message.uid },
				{ mailboxId: a.junk.mailboxId, uid: junkUid },
			),
		);

		await pushFlag(a, event, 3);

		assert.ok(await isOwed(a));
		await pushFlag(a, event);
		assert.deepEqual(seenOnServer(a, "Junk"), [true]);
		assert.equal(await a.w.client.flagPush.find(messageId, SEEN), null);
	});

	it("keeps the marker and redelivers when the connection drops", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		a.w.imap.failNext.STORE = new Error("Connection reset");

		await assert.rejects(pushFlag(a, event), /Connection reset/);

		assert.ok(await isOwed(a));
	});

	it("shows the mail as it was at once when the server does not take the change", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		await star(a);
		a.w.imap.ignoreNext.add("STORE");
		await pushFlag(a, event);
		a.w.imap.ignoreNext.add("STORE");
		await pushFlag(a, { ...event, flagName: FLAGGED });

		assert.deepEqual(await shown(a), {
			isRead: false,
			hasStars: false,
			star: "none",
			flags: [],
			owed: 0,
		});
	});

	it("shows the mail as it was when the last attempt fails and the server still answers", async () => {
		for (const verb of ["STORE", "SELECT", "EXAMINE"] as const) {
			const a = await arrange();
			const event = await markAsRead(a);
			a.w.imap.failNext.STORE = new Error("Connection reset");
			a.w.imap.failNext[verb] = new Error("Command failed");

			await pushFlag(a, event, 3);

			const { isRead, owed } = await shown(a);
			assert.deepEqual({ isRead, owed }, { isRead: false, owed: 0 }, verb);
		}
	});

	it("leaves a keyword in the app alone when the last attempt fails", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		await pushFlag(a, event);
		await a.w.client.flagPush.put({
			messageId: a.message.messageId,
			flagName: "$Junk",
			accountId: a.w.account.accountId,
			accountConfigId: a.w.account.accountConfigId,
			mailboxId: a.inbox.mailboxId,
			operation: "remove",
		});
		a.w.imap.failNext.STORE = new Error("Command failed");

		await pushFlag(a, { ...event, flagName: "$Junk" }, 3);

		const { flags, owed } = await shown(a);
		assert.deepEqual({ flags, owed }, { flags: [SEEN], owed: 0 });
		assert.equal(await undoneAt(a), undefined);
	});

	it("shows the mail as it was when the connection broke in every attempt", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const pool = a.w.connectVia(() => {
			const connection = a.w.imap.connection();
			connection.changeFlag = async () => {
				Object.assign(connection, { isConnected: false });
				throw new Error("Connection reset");
			};
			const { openBox } = connection;
			connection.openBox = async (...box) => {
				if (!connection.isConnected) throw new Error("Not connected");
				return openBox(...box);
			};
			return {
				getConnection: async () => connection,
				disconnect: async () => {},
			};
		});

		await handleFlagPush(event, a.w.ctx({ pool }), 3);

		const { isRead, owed } = await shown(a);
		assert.deepEqual({ isRead, owed }, { isRead: false, owed: 0 });
	});

	it("still owes the change when the server cannot be reached at the last attempt", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const pool = a.w.connectVia(() => ({
			getConnection: async () => {
				throw new Error("ECONNREFUSED");
			},
			disconnect: async () => {},
		}));

		await assert.rejects(
			handleFlagPush(event, a.w.ctx({ pool }), 3),
			/ECONNREFUSED/,
		);

		assert.ok(await isOwed(a));
		assert.equal((await shown(a)).isRead, true);
	});

	it("keeps the mail and the change when the server renumbered the folder before the last attempt asks again", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const { messageId, uid } = a.message;
		const pool = a.w.connectVia(() => {
			const connection = a.w.imap.connection();
			const changeFlag = connection.changeFlag;
			connection.changeFlag = async (...change) => {
				a.w.imap.renumber("INBOX", 99);
				a.w.imap.expunge("INBOX", uid);
				a.w.imap.failNext.STORE = new Error("Connection reset");
				return changeFlag(...change);
			};
			return {
				getConnection: async () => connection,
				disconnect: async () => {},
			};
		});

		await handleFlagPush(event, a.w.ctx({ pool }), 3);

		assert.equal((await a.w.row(messageId))?.uid, uid);
		assert.equal((await shown(a)).isRead, true);
		assert.ok(await isOwed(a));
		assert.equal(
			(await a.w.client.mailbox.get(a.w.account.accountId, a.inbox.mailboxId))
				.cursorState,
			MailboxCursorState.cursor_invalid,
		);
	});

	it("keeps the change that was made while the one before it was stored", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const { accountConfigId, accountId } = a.w.account;
		beforeNext(a.w.client.flagPush, "delete", () =>
			a.w.client.flagQueue.markAsUnread(
				accountConfigId,
				a.message.messageId,
				accountId,
			),
		);

		await pushFlag(a, event);
		assert.deepEqual(seenOnServer(a, "INBOX"), [true]);
		await pushFlag(a, queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH"));

		assert.deepEqual(seenOnServer(a, "INBOX"), [false]);
		assert.equal((await shown(a)).owed, 0);
	});

	it("keeps the last change when the person goes back and forth while the first is stored", async () => {
		const a = await arrange();
		const event = await markAsRead(a);
		const { accountConfigId, accountId } = a.w.account;
		beforeNext(a.w.client.flagPush, "delete", async () => {
			const { flagQueue } = a.w.client;
			const args = [accountConfigId, a.message.messageId, accountId] as const;
			await setTimeout(2);
			await flagQueue.markAsUnread(...args);
			await flagQueue.markAsRead(...args);
		});

		await pushFlag(a, event);
		assert.equal((await shown(a)).owed, 1);
	});
});

describe("a flag change that waited", () => {
	const LATE = FLAG_PUSH_TIME_LIMIT_MS.afterFirstTry + 1;
	const NEXT_DAY = FLAG_PUSH_TIME_LIMIT_MS.afterMade + 1;
	const changes = [
		{ input: { isRead: true }, flag: SEEN, before: [], wanted: [SEEN] },
		{ input: { isRead: false }, flag: SEEN, before: [SEEN], wanted: [] },
		{
			input: { isStarred: true },
			flag: FLAGGED,
			before: [],
			wanted: [FLAGGED],
		},
		{
			input: { isStarred: false },
			flag: FLAGGED,
			before: [FLAGGED],
			wanted: [],
		},
	];
	type Change = (typeof changes)[number];

	const clock = (t: TestContext): ((ms: number) => void) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		return (ms) => t.mock.timers.tick(ms);
	};

	const make = async (a: Arranged, input: Change["input"]) => {
		await a.w.client.flagQueue.updateFlags(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.w.account.accountId,
			input,
		);
		return queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH");
	};

	const away = (a: Arranged) =>
		a.w.ctx({
			pool: a.w.connectVia(() => ({
				getConnection: async () => {
					throw new Error("ECONNREFUSED");
				},
				disconnect: async () => {},
			})),
		});

	/** The change is made and tried while the server is away. */
	const missed = async ({ before, input }: Change) => {
		const a = await arrange();
		a.w.imap.store("INBOX", [a.message.uid], before);
		await a.w.sync(a.inbox.mailboxId);
		const event = await make(a, input);
		await assert.rejects(handleFlagPush(event, away(a), 3), /ECONNREFUSED/);
		return { a, event };
	};

	const flagsInApp = async (a: Arranged) => {
		const { isRead, hasStars, flags, owed } = await shown(a);
		assert.equal(owed, 0);
		const listed = [...(hasStars ? [FLAGGED] : []), ...(isRead ? [SEEN] : [])];
		assert.deepEqual([...flags].sort(), listed);
		return listed;
	};

	/** The unread count of INBOX in the folder list, waiting changes included. */
	const unreadInApp = async (a: Arranged) => {
		const { accountConfigId, accountId } = a.w.account;
		const { items } = (await handlers.MailboxOperations_listMailboxes(
			{ request: { params: { accountId }, query: {} } } as never,
			{ client: a.w.client, identity: { accountConfigId } } as never,
		)) as { items: Array<{ mailboxId: string; unseenCount: number }> };
		return items.find((item) => item.mailboxId === a.inbox.mailboxId)
			?.unseenCount;
	};

	const flagsOnServer = (a: Arranged) =>
		a.w.imap.flagsOf("INBOX", a.message.uid);

	const round = (a: Arranged) =>
		syncMailboxes(
			{
				type: "SYNC_MAILBOXES",
				explicitRequest: true,
				eventId: "round",
				timestamp: Date.now(),
				accountId: a.w.account.accountId,
			},
			a.w.ctx(),
		);

	for (const change of changes) {
		const name = JSON.stringify(change.input);

		it(`still arrives within the time limit: ${name}`, async (t) => {
			const tick = clock(t);
			const { a, event } = await missed(change);

			tick(FLAG_PUSH_TIME_LIMIT_MS.afterFirstTry);
			await pushFlag(a, event);

			assert.deepEqual(flagsOnServer(a), change.wanted);
			assert.deepEqual(await flagsInApp(a), change.wanted);
		});

		it(`is dropped after the time limit, and the list, the flags and the unread count match the server: ${name}`, async (t) => {
			const tick = clock(t);
			for (const onServer of [change.before, change.wanted]) {
				const { a, event } = await missed(change);
				a.w.imap.store("INBOX", [a.message.uid], onServer);
				await a.w.sync(a.inbox.mailboxId);

				tick(LATE);
				await pushFlag(a, event);

				assert.deepEqual(a.w.imap.commands("STORE"), []);
				assert.deepEqual(flagsOnServer(a), onServer);
				assert.deepEqual(await flagsInApp(a), onServer);
				assert.equal(await unreadInApp(a), onServer.includes(SEEN) ? 0 : 1);
			}
		});
	}

	it("gets no more time from the rounds that send it again", async (t) => {
		const tick = clock(t);
		const { a, event } = await missed(changes[0]);

		for (let waited = 0; waited < LATE; waited += LATE / 4) {
			tick(LATE / 4);
			await round(a);
			if (waited + LATE / 4 < LATE) {
				await assert.rejects(handleFlagPush(event, away(a), 1));
			}
		}
		await pushFlag(a, event);

		assert.deepEqual(flagsOnServer(a), []);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("goes out after that limit when no worker tried it yet, also with a round in between", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		const messages = [a.message];
		while (messages.length < 30) messages.push(await a.w.message(a.inbox));
		for (const message of messages) {
			await make({ ...a, message }, { isRead: true });
		}
		tick(LATE);
		await round(a);

		const jobs = a.w.queued().filter((body) => body.type === "FLAG_PUSH");
		assert.equal(jobs.length, 30);
		for (const job of jobs) await pushFlag(a, job as unknown as FlagPushEvent);

		assert.equal(
			a.w.imap.messages("INBOX").filter((m) => m.flags.includes(SEEN)).length,
			30,
		);
	});

	it("goes out after that limit when it only waited for Remit's own move", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		const move = await moveToJunk(a);
		await pushFlag(a, await markAsRead(a));

		tick(LATE);
		await pushMove(a, move);
		await round(a);
		await pushFlag(a, queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH"));

		assert.deepEqual(seenOnServer(a, "Junk"), [true]);
		assert.equal((await shown(a)).owed, 0);
	});

	it("is dropped after a day when no worker ever tried it", async (t) => {
		const tick = clock(t);
		for (const [age, onServer] of [
			[NEXT_DAY - 1, [SEEN]],
			[NEXT_DAY, []],
		] as const) {
			const a = await arrange();
			a.w.queue.answer(async () => {
				throw new Error("queue down");
			});
			await make(a, { isRead: true }).catch(() => {});
			a.w.queue.answer(async () => ({}));

			tick(age);
			await round(a);
			await pushFlag(a, queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH"));

			assert.deepEqual(flagsOnServer(a), onServer);
			assert.deepEqual(await flagsInApp(a), onServer);
		}
	});

	it("is dropped after a day, also when its first try is only then and fails", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		const event = await make(a, { isRead: true });

		tick(NEXT_DAY);
		await assert.rejects(handleFlagPush(event, away(a), 1), /ECONNREFUSED/);
		await pushFlag(a, event, 2);

		assert.deepEqual(a.w.imap.commands("STORE"), []);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("is dropped by a round after a day when its job was lost", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		await make(a, { isRead: true });
		const jobs = () =>
			a.w.queued().filter((body) => body.type === "FLAG_PUSH").length;
		assert.equal(jobs(), 1);

		tick(60 * 60 * 1000);
		await round(a);
		assert.equal(jobs(), 1);

		tick(NEXT_DAY);
		await round(a);
		assert.equal(jobs(), 2);
		await pushFlag(a, queuedOf<FlagPushEvent>(a.w, "FLAG_PUSH"));

		assert.deepEqual(a.w.imap.commands("STORE"), []);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("goes out once when two of its jobs wait for the connection", async () => {
		const { a, event } = await missed(changes[0]);
		const pool = a.w.connectVia(() => ({
			getConnection: async () => {
				await pushFlag(a, event);
				a.w.imap.store("INBOX", [a.message.uid], []);
				return a.w.imap.connection();
			},
			disconnect: async () => {},
		}));

		await handleFlagPush(event, a.w.ctx({ pool }), 1);

		assert.equal(a.w.imap.commands("STORE").length, 1);
		assert.deepEqual(flagsOnServer(a), []);
	});

	it("is dropped after the time limit when the move it waited for could not reach the server either", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		const move = await moveToJunk(a);
		const event = await markAsRead(a);
		await assert.rejects(handleFlagPush(event, away(a), 3), /ECONNREFUSED/);

		tick(LATE);
		await pushMove(a, move);
		await pushFlag(a, event);

		assert.deepEqual(seenOnServer(a, "Junk"), [false]);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("has its time limit while the account has to sign in again, also behind a move", async (t) => {
		const tick = clock(t);
		const a = await arrange();
		const move = await moveToJunk(a);
		const event = await markAsRead(a);
		const { accountId } = a.w.account;
		const connectionState = (state: ConnectionStateValue) =>
			a.w.client.account.update(accountId, { connectionState: state });
		await connectionState(ConnectionState.ReauthRequired);
		await pushFlag(a, event);
		assert.ok(await isOwed(a));
		await connectionState(ConnectionState.Authenticated);

		tick(LATE);
		await pushMove(a, move);
		await pushFlag(a, event);

		assert.deepEqual(seenOnServer(a, "Junk"), [false]);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("gets no more time from what it waits for after its first try", async (t) => {
		const tick = clock(t);
		const { a, event } = await missed(changes[0]);
		const { messageId, uid } = a.message;
		const renumber = (from: number, to: number) =>
			a.w.client.message.renumberUids(a.inbox.mailboxId, [
				{ messageId, uid: from, newUid: to },
			]);
		beforeNext(a.w.client.mailbox, "get", () => renumber(uid, 9));
		await pushFlag(a, event);
		assert.ok(await isOwed(a));
		await renumber(9, uid);
		const move = await moveToJunk(a);
		await pushFlag(a, event);

		tick(LATE);
		await pushMove(a, move);
		await pushFlag(a, event);

		assert.deepEqual(seenOnServer(a, "Junk"), [false]);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("makes way for the same change that the person made again meanwhile", async (t) => {
		const tick = clock(t);
		const { a, event } = await missed(changes[0]);
		tick(LATE);
		const pool = a.w.connectVia(() => {
			const connection = a.w.imap.connection();
			const { fetchMessages } = connection;
			connection.fetchMessages = async (uids) => {
				await make(a, { isRead: false });
				tick(1);
				await make(a, { isRead: true });
				return fetchMessages(uids);
			};
			return {
				getConnection: async () => connection,
				disconnect: async () => {},
			};
		});

		await handleFlagPush(event, a.w.ctx({ pool }), 1);
		assert.equal((await shown(a)).isRead, true);
		await pushFlag(a, event);

		assert.deepEqual(flagsOnServer(a), [SEEN]);
		assert.deepEqual(await flagsInApp(a), [SEEN]);
	});

	it("ends at the last attempt when its folder doesn't open, and waits when the server is away", async (t) => {
		const tick = clock(t);
		const { a, event } = await missed(changes[0]);
		const { failNext } = a.w.imap;
		tick(LATE);

		await assert.rejects(handleFlagPush(event, away(a), 3), /ECONNREFUSED/);
		assert.ok(await isOwed(a));

		failNext.SELECT = new Error("Command failed");
		await assert.rejects(pushFlag(a, event, 2), /Command failed/);
		assert.ok(await isOwed(a));

		failNext.SELECT = new Error("Command failed");
		failNext.EXAMINE = new Error("Command failed");
		await pushFlag(a, event, 3);
		assert.deepEqual(a.w.imap.commands("STORE"), []);
		assert.deepEqual(await flagsInApp(a), []);
	});

	it("is given up when another client deleted the mail", async (t) => {
		const tick = clock(t);
		const { a, event } = await missed(changes[0]);
		a.w.imap.expunge("INBOX", a.message.uid);

		tick(LATE);
		await pushFlag(a, event);

		assert.equal((await shown(a)).owed, 0);
	});

	describe("in the sync status", () => {
		const inApp = async (a: Arranged) => ({
			flags: await flagsInApp(a),
			unread: await unreadInApp(a),
		});

		/** What the app reads right before the time moves. */
		const inAppWhenItMoves = (a: Arranged) => {
			const read: Awaited<ReturnType<typeof inApp>>[] = [];
			beforeNext(a.w.client.accountSetting, "upsert", async () => {
				read.push(await inApp(a));
			});
			return read;
		};

		const asOnServer = (flags: string[]) => ({
			flags,
			unread: flags.includes(SEEN) ? 0 : 1,
		});

		for (const change of changes) {
			const name = JSON.stringify(change.input);

			it(`moves once a refused change is undone, and the app then reads what is true: ${name}`, async () => {
				const { a, event } = await missed(change);
				assert.equal(await undoneAt(a), undefined);
				const read = inAppWhenItMoves(a);
				const from = Date.now();
				a.w.imap.ignoreNext.add("STORE");

				await pushFlag(a, event);

				assert.deepEqual(read, [asOnServer(change.before)]);
				assert.ok(Number(await undoneAt(a)) >= from);
			});

			it(`moves once a late change is dropped, and the app then reads what is true: ${name}`, async (t) => {
				const tick = clock(t);
				for (const onServer of [change.before, change.wanted]) {
					const { a, event } = await missed(change);
					a.w.imap.store("INBOX", [a.message.uid], onServer);
					await a.w.sync(a.inbox.mailboxId);
					assert.equal(await undoneAt(a), undefined);
					const read = inAppWhenItMoves(a);
					tick(LATE);

					await pushFlag(a, event);

					assert.deepEqual(read, [asOnServer(onServer)]);
					assert.equal(await undoneAt(a), Date.now());
				}
			});

			it(`stays as it was when the change arrives: ${name}`, async (t) => {
				const tick = clock(t);
				const { a, event } = await missed(change);
				a.w.imap.ignoreNext.add("STORE");
				await pushFlag(a, event);
				const before = await undoneAt(a);
				assert.ok(before);
				tick(1000);

				await pushFlag(a, await make(a, change.input));

				assert.deepEqual(flagsOnServer(a), change.wanted);
				assert.equal(await undoneAt(a), before);
			});
		}

		it("moves at the next attempt when the worker stopped right after the undo", async () => {
			const { a, event } = await missed(changes[0]);
			a.w.imap.ignoreNext.add("STORE");
			beforeNext(a.w.client.accountSetting, "upsert", async () => {
				throw new Error("no database");
			});
			await assert.rejects(pushFlag(a, event), /no database/);
			assert.deepEqual(await inApp(a), asOnServer([]));
			assert.equal(await undoneAt(a), undefined);

			await pushFlag(a, event, 2);

			assert.ok(await undoneAt(a));
		});

		it("stays absent when another job for the change finds it done", async () => {
			const { a, event } = await missed(changes[0]);
			await pushFlag(a, event);
			await pushFlag(a, event);
			assert.equal(await undoneAt(a), undefined);
		});
	});
});

describe("a placement move push", () => {
	it("moves the message on the server, settles the row and clears the marker", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);

		await pushMove(a, event);

		const [junkUid] = a.w.imap.uids("Junk", a.message.messageIdHeader);
		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.uid, junkUid);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("withholds the sender of a filing that was cut off before it did", async () => {
		const a = await arrange();
		const { accountConfigId, accountId } = a.w.account;
		beforeNext(a.w.client.address, "reconcileJunkOnlyForMessage", async () => {
			throw new Error("cut off");
		});
		await assert.rejects(moveToJunk(a), /cut off/);

		await pushMove(a, {
			type: "PLACEMENT_MOVE_PUSH",
			eventId: "redriven",
			timestamp: 1,
			accountId,
			accountConfigId,
			messageId: a.message.messageId,
		});

		const { envelopeAddress } = await a.w.client.message.describe(
			a.message.messageId,
		);
		const sender = await a.w.client.address.getAddress(
			accountConfigId,
			envelopeAddress.find(({ addressRole }) => addressRole === "from")
				?.addressId ?? "",
		);
		assert.equal(sender.flags.junkOnly?.value, true);
	});

	it("finds a mail without a Message-ID when the server sends no COPYUID", async () => {
		const a = await arrange({ unnamed: true });
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Junk", unnamedMail("another"), { uid: 7 });

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.deepEqual(a.w.imap.uids("Junk"), [7, 8]);
		assert.equal(row?.uid, 8);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.status, MessageStatus.active);
	});

	// Issue #1122: the destination already held an older copy, and the row must
	// bind to the one this MOVE delivered.
	it("binds to the copy this move delivered when the server sends no COPYUID", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));

		await pushMove(a, event);

		const copies = a.w.imap.uids("Junk", a.message.messageIdHeader);
		assert.equal(copies.length, 2);
		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, Math.max(...copies));
		assert.equal(row?.status, MessageStatus.active);
	});

	it("settles a move that landed although the server answers NONEXISTENT", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		const junkUid = a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));
		a.w.imap.failNext.MOVE = new Error(
			"Command failed: NONEXISTENT no such message",
		);

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, junkUid);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("creates a destination the server does not have and redelivers", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.removeFolder("Junk");

		await assert.rejects(pushMove(a, event), /did not exist/);

		assert.deepEqual(a.w.imap.commands("CREATE"), ["CREATE Junk"]);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
	});

	it("keeps the marker and redelivers when the connection drops", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await assert.rejects(pushMove(a, event), /Connection reset/);

		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
	});

	it("binds to no older copy while the source still holds the message", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));

		await assert.rejects(pushMove(a, event), /unresolved/);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.uid, a.message.uid);
		assert.equal(row?.status, MessageStatus.moving);
	});

	it("trusts the source's list of UIDs over a FETCH that leaves the message out", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.ignoreNext.add("MOVE");
		const connection = a.w.imap.connection();
		connection.fetchMessages = async () => [];
		const pool = a.w.connectVia(() => ({
			getConnection: async () => connection,
			disconnect: async () => {},
		}));

		await assert.rejects(
			handlePlacementMovePush(event, a.w.ctx({ pool }), 1),
			/unresolved/,
		);
	});

	it("gives the row back once neither folder holds the message, and asks for a search", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.empty("INBOX");

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.uid, a.message.uid);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, MessageMutation.none);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
		assert.equal(pushesOf(a), 2);
	});

	it("gives the row back when the last attempt breaks and neither folder holds the message", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await pushMove(a, event, 3);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(pushesOf(a), 2);
	});

	it("settles at the destination when the last attempt breaks after the message landed", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		const landed = a.w.imap.deliver("Junk", mail(a.message.messageIdHeader));
		a.w.imap.failNext.MOVE = new Error("Connection reset");

		await pushMove(a, event, 3);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.junk.mailboxId);
		assert.equal(row?.uid, landed);
		assert.equal(row?.status, MessageStatus.active);
	});

	it("still searches when the worker stopped before it dropped the marker", async () => {
		const a = await arrange();
		const projects = await a.w.folder("Projects");
		const event = await moveToJunk(a);
		a.w.imap.empty("INBOX");
		const movedTo = a.w.imap.deliver(
			"Projects",
			mail(a.message.messageIdHeader),
		);
		beforeNext(a.w.client.placementMove, "delete", async () => {
			throw new Error("stopped");
		});
		await assert.rejects(pushMove(a, event), /stopped/);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));

		await pushMove(a, event, 2);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, projects.mailboxId);
		assert.equal(row?.uid, movedTo);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("keeps a mail with nothing to search by", async () => {
		const held = await arrange({ messageIdHeader: "" });
		const heldEvent = await moveToJunk(held);
		held.w.imap.uidplus = false;
		held.w.imap.ignoreNext.add("MOVE");
		await assert.rejects(pushMove(held, heldEvent), /unresolved/);

		const gone = await arrange({ messageIdHeader: "" });
		const goneEvent = await moveToJunk(gone);
		gone.w.imap.uidplus = false;
		const [{ raw }] = gone.w.imap.messages("INBOX");
		gone.w.imap.empty("INBOX");
		await gone.w.folder("Archive");
		gone.w.imap.deliver("Archive", raw);
		await pushMove(gone, goneEvent);
		await pushMove(gone, goneEvent, 2);
		assert.equal(
			(await gone.w.row(gone.message.messageId))?.mailboxId,
			gone.inbox.mailboxId,
		);
	});

	it("gives the move up when the destination holds the mail with other content", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.uidplus = false;
		a.w.imap.empty("INBOX");
		a.w.imap.deliver("Junk", mail(a.message.messageIdHeader, "[SPAM] test"));

		await pushMove(a, event);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(row?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(row?.abandonedMutation, MessageMutation.none);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	// A worker that stops between settling the row and dropping the marker.
	it("moves nothing for a marker whose move has settled", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		a.w.imap.deliver("INBOX", mail("<other@example.com>"));
		await a.w.client.message.updateUid(
			a.message.messageId,
			2,
			a.junk.mailboxId,
		);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("moves once when the push of the same move finished before the overtaken call sent its own", async () => {
		const a = await arrange();
		const [, overtaken] = await moveToJunkOvertaken(a, (winner) =>
			pushMove(a, winner),
		);

		await pushMove(a, overtaken);

		assert.equal(a.w.imap.commands("MOVE").length, 1);
		await assertMovedOnce(a);
	});

	it("moves once when two pushes of the same move overlap", async () => {
		const a = await arrange();
		const pushes = await moveToJunkOvertaken(a);
		assert.equal(pushes.length, 2);

		await Promise.all(pushes.map((event) => pushMove(a, event)));

		await assertMovedOnce(a);
	});

	it("drops the marker without connecting when a newer move took the message elsewhere", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		const archive = await a.w.folder("Archive");
		await a.w.client.message.transitionPlacement(
			a.message.messageId,
			{ mailboxId: a.junk.mailboxId },
			{ mailboxId: archive.mailboxId },
		);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("drops the marker without connecting when the destination mailbox was deleted", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.mailbox.delete(a.w.account.accountId, a.junk.mailboxId);

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("keeps the marker and moves nothing while the source cursor is rebuilding", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.ok(await a.w.client.placementMove.find(a.message.messageId));
		assert.deepEqual(a.w.imap.uids("INBOX"), [a.message.uid]);
	});

	it("ends without connecting when the mail was removed before its push", async () => {
		const a = await arrange();
		const event = await moveToJunk(a);
		await a.w.client.message.delete(a.message.messageId, "MayReturn");

		await pushMove(a, event);

		assert.equal(a.w.imap.connections, 0);
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});
});
