/**
 * A mail that a person still wants is never erased, whatever other jobs do in
 * the middle of the erase, and one that nothing needs still is. Each test runs
 * the other job right before the server gets the EXPUNGE or right after the
 * sweep read its rows, on a connection of its own, as a pool that opens extra
 * connections does.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { MessagePlacementUnsettledError } from "@remit/data-ports/errors";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MessageCategory,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	ExpungeRefusedError,
	PlacementMoveService,
} from "@remit/mailbox-service";
import { eml } from "@remit/mailbox-service/test-helpers/fake-imap";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type { ProcessContext } from "../context.js";
import type {
	EmptyTrashEvent,
	MessageCopyEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
} from "../events.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
	type StrandedPlacementEvent,
} from "../scheduler/stranded-placement-redrive.js";
import {
	mail,
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { handleEmptyTrash } from "./empty-trash.js";
import { handleMessageCopy } from "./message-copy.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMessages } from "./sync-messages.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	trash: MailboxItem;
	/** The mail that somebody else also has a use for. */
	message: SeededMessage;
	/** A mail in Trash that nothing needs. */
	other: SeededMessage;
}

type Meanwhile = () => Promise<unknown>;

const arrange = async (): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	return {
		w,
		inbox,
		trash,
		message: await w.message(trash),
		other: await w.message(trash),
	};
};

const lastQueued = <T>(a: Arranged): T => a.w.queued().at(-1) as unknown as T;

const press = async (a: Arranged): Promise<EmptyTrashEvent> => {
	const { accountConfigId, accountId } = a.w.account;
	await a.w.client.messageMove.emptyTrash(accountConfigId, accountId);
	return lastQueued(a);
};

const eraseOne = async (
	a: Arranged,
	message = a.message,
): Promise<MessageDeleteEvent> => {
	const { accountConfigId, accountId } = a.w.account;
	await a.w.client.messageMove.deleteMessage(
		accountConfigId,
		message.messageId,
		accountId,
		{ permanent: true },
	);
	return lastQueued(a);
};

const moveOut = async (
	a: Arranged,
	message = a.message,
): Promise<MessageMoveEvent> => {
	const { accountConfigId, accountId } = a.w.account;
	await a.w.client.messageMove.moveMessage(
		accountConfigId,
		message.messageId,
		a.inbox.mailboxId,
		accountId,
		a.trash.mailboxId,
	);
	return lastQueued(a);
};

const copyOut = async (
	a: Arranged,
	message = a.message,
): Promise<MessageCopyEvent> => {
	const { accountConfigId, accountId } = a.w.account;
	await a.w.client.messageMove.copyMessage(
		accountConfigId,
		message.messageId,
		a.inbox.mailboxId,
		accountId,
	);
	return lastQueued(a);
};

/** A context whose connection runs `meanwhile` once, right before the EXPUNGE. */
const interrupted = async (a: Arranged, meanwhile: Meanwhile) => {
	const scope = a.w.scope();
	const connection = await scope.getConnection();
	const erase = connection.deleteMessages;
	connection.deleteMessages = async (uids) => {
		connection.deleteMessages = erase;
		await meanwhile();
		return erase(uids);
	};
	return a.w.ctx({ pool: a.w.connectVia(() => scope) });
};

const arrivals = (a: Arranged, message = a.message): number =>
	a.w.imap.uids("INBOX", message.messageIdHeader).length;

const inTrash = (a: Arranged, message = a.message): boolean =>
	a.w.imap.uids("Trash", message.messageIdHeader).length > 0;

const redrive = async (a: Arranged): Promise<StrandedPlacementEvent[]> => {
	const emitted: StrandedPlacementEvent[] = [];
	await redriveStrandedPlacements(
		{
			client: a.w.client,
			emit: async (event) => {
				emitted.push(event);
			},
			log: a.w.log,
		},
		a.w.account,
		Date.now() + STRANDED_PLACEMENT_AFTER_MILLIS + 60_000,
	);
	return emitted;
};

const deliver = async (
	a: Arranged,
	event: StrandedPlacementEvent,
): Promise<void> => {
	const stamped = { ...event, eventId: "redriven", timestamp: Date.now() };
	if (event.type === "MESSAGE_DELETE") {
		await handleMessageDelete(stamped as MessageDeleteEvent, a.w.ctx(), 1);
	}
	if (event.type === "MESSAGE_COPY") {
		await handleMessageCopy(stamped as MessageCopyEvent, a.w.ctx(), 1);
	}
};

/**
 * What a person sees after a try to take the mail out of Trash in the middle of
 * an erase: either the move was refused and the mail is erased as they asked
 * first, or it was accepted and the mail arrives.
 */
const assertNothingLost = async (
	a: Arranged,
	move: MessageMoveEvent | undefined,
): Promise<void> => {
	if (!move) {
		assert.equal(inTrash(a), false, "a mail that couldn't be moved is erased");
		return;
	}
	await handleMessageMove(move, a.w.ctx(), 1);
	assert.equal(arrivals(a), 1, "a mail that could be moved out arrives");
};

const tryMoveOut = (a: Arranged): Promise<MessageMoveEvent | undefined> =>
	moveOut(a).catch((error: unknown) => {
		if (error instanceof MessagePlacementUnsettledError) return undefined;
		throw error;
	});

describe("a mark given back while another job erases", () => {
	const givers: Array<{
		name: string;
		prepare: (a: Arranged) => Promise<EmptyTrashEvent>;
		giveBack: (a: Arranged, event: EmptyTrashEvent) => Promise<unknown>;
	}> = [
		{
			name: "an Empty Trash that refuses, because the folder waits for a rebuild",
			prepare: press,
			giveBack: async (a, event) => {
				const { accountId } = a.w.account;
				const { mailboxId } = a.trash;
				await a.w.client.mailbox.update(accountId, mailboxId, {
					cursorState: MailboxCursorState.cursor_invalid,
				});
				await handleEmptyTrash(event, a.w.ctx());
				await a.w.client.mailbox.update(accountId, mailboxId, {
					cursorState: MailboxCursorState.normal,
				});
			},
		},
		{
			name: "the scheduler, an hour later",
			prepare: press,
			giveBack: async (a) => {
				// Sent while the mark still waited, and run now.
				for (const event of await redrive(a)) {
					if (event.type !== "MESSAGE_DELETE") continue;
					const { uidValidity: _, ...unnumbered } = event;
					await deliver(a, unnumbered);
				}
			},
		},
		{
			name: "a permanent delete that gives up",
			prepare: async (a) => {
				await eraseOne(a);
				return press(a);
			},
			giveBack: async (a) => {
				const erase = a.w
					.queued()
					.find((body) => body.type === "MESSAGE_DELETE");
				a.w.imap.failNext.SELECT = new Error("connection dropped");
				await handleMessageDelete(
					erase as unknown as MessageDeleteEvent,
					a.w.ctx(),
					3,
				);
			},
		},
	];

	for (const { name, prepare, giveBack } of givers) {
		it(`erases no mail that ${name} let a person move out`, async () => {
			const a = await arrange();
			const event = await prepare(a);
			let move: MessageMoveEvent | undefined;

			await handleEmptyTrash(
				event,
				await interrupted(a, async () => {
					await giveBack(a, event);
					move = await tryMoveOut(a);
				}),
			);

			await assertNothingLost(a, move);
			assert.equal(inTrash(a, a.other), false, "the other mail is erased");
		});
	}

	const requests: Array<{
		name: string;
		request: (a: Arranged) => Promise<unknown>;
		erase: (event: unknown, ctx: ProcessContext) => Promise<void>;
	}> = [
		{
			name: "a press",
			request: press,
			erase: (event, ctx) => handleEmptyTrash(event as EmptyTrashEvent, ctx),
		},
		{
			name: "a permanent delete",
			request: (a) => eraseOne(a),
			erase: (event, ctx) =>
				handleMessageDelete(event as MessageDeleteEvent, ctx, 1),
		},
	];

	// The queue took the event of the request, and its answer got lost.
	for (const { name, request, erase } of requests) {
		it(`erases no mail that ${name} which failed let a person move out`, async () => {
			const a = await arrange();
			let taken = (): void => {};
			let loseAnswer = (): void => {};
			const isTaken = new Promise<void>((resolve) => {
				taken = resolve;
			});
			const isLost = new Promise<void>((resolve) => {
				loseAnswer = resolve;
			});
			a.w.queue.answer(async () => {
				taken();
				await isLost;
				throw new Error("connection dropped");
			});
			const requested = request(a).catch(() => undefined);
			await isTaken;
			a.w.queue.answer(async () => ({}));
			let move: MessageMoveEvent | undefined;

			await erase(
				lastQueued(a),
				await interrupted(a, async () => {
					loseAnswer();
					await requested;
					move = await tryMoveOut(a);
				}),
			);

			await assertNothingLost(a, move);
		});
	}

	// The mark was given back and set again, so it is not the one the sweep read.
	it("erases no mail that was copied between two marks", async () => {
		const a = await arrange();
		const event = await press(a);
		const { message } = a.w.client;
		let copy: MessageCopyEvent | undefined;
		beforeNext(message, "claimForErase", async () => {
			await handleEmptyTrash(
				{ ...event, trashUidValidity: 99 },
				a.w.ctx({ pool: a.w.connectVia(a.w.scope) }),
			);
			copy = await copyOut(a);
			await eraseOne(a);
		});

		await handleEmptyTrash(event, a.w.ctx());

		assert.ok(copy);
		await handleMessageCopy(copy, a.w.ctx(), 1);
		assert.equal(arrivals(a), 1);
	});

	it("still erases a mail that was categorized in the middle of the sweep", async () => {
		const a = await arrange();
		const event = await press(a);
		beforeNext(a.w.client.message, "claimForErase", async () => {
			await a.w.client.message.update(a.message.messageId, {
				category: MessageCategory.newsletter,
			});
		});

		await handleEmptyTrash(event, a.w.ctx());

		assert.deepEqual(a.w.imap.uids("Trash"), []);
	});
});

/** A second row for the mail, as an older version could leave one. */
const addTwin = async (
	{ w, inbox, trash, message }: Arranged,
	{ uid, messageIdHeader } = message,
	folder = trash,
): Promise<SeededMessage> => {
	const elsewhere = folder === trash ? inbox : trash;
	const twin = await w.message(elsewhere, { messageIdHeader });
	w.imap.expunge(elsewhere.fullPath, twin.uid);
	await w.client.message.updateUid(twin.messageId, uid, folder.mailboxId);
	return twin;
};

describe("a permanent delete of a mail with a second row", () => {
	it("lets the mail arrive in the folder the other row is on its way to", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const move = await moveOut(a, twin);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);
		await handleMessageMove(move, a.w.ctx(), 1);

		assert.equal(arrivals(a), 1);
		assert.equal((await a.w.row(twin.messageId))?.mailboxId, a.inbox.mailboxId);
	});

	it("does so too when the other row is moved out right before the erase", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const event = await eraseOne(a);
		let move: MessageMoveEvent | undefined;

		await handleMessageDelete(
			event,
			await interrupted(a, async () => {
				move = await moveOut(a, twin).catch((error: unknown) => {
					if (error instanceof MessagePlacementUnsettledError) return undefined;
					throw error;
				});
			}),
			1,
		);

		await assertNothingLost(a, move);
	});

	it("keeps it when the move of the other row gave up", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const move = await moveOut(a, twin);
		const event = await eraseOne(a);
		a.w.imap.failNext.MOVE = new Error("connection dropped");
		await handleMessageMove(move, a.w.ctx(), 3);

		await handleMessageDelete(event, a.w.ctx(), 1);

		assert.equal(inTrash(a), true);
	});

	it("keeps it while a copy of the other row still has to be made", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const copy = await copyOut(a, twin);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);
		await handleMessageCopy(copy, a.w.ctx(), 1);

		assert.equal(inTrash(a), true);
		assert.equal(arrivals(a), 1);
	});

	it("erases it when both rows are in the folder, and leaves neither row", async () => {
		const a = await arrange();
		const twin = await addTwin(a);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);
		const lastOf = (type: string) =>
			a.w.queued().findLast((body) => body.type === type) as never;
		await handleMessageDelete(lastOf("MESSAGE_DELETE"), a.w.ctx(), 1);
		await handlePlacementMovePush(lastOf("PLACEMENT_MOVE_PUSH"), a.w.ctx(), 1);

		assert.equal(inTrash(a), false);
		assert.equal(await a.w.row(a.message.messageId), undefined);
		assert.equal(await a.w.row(twin.messageId), undefined);
	});

	it("takes the labels of the erased row along, and keeps those of the other row", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const { accountConfigId } = a.w.account;
		const { messageLabel } = a.w.client;
		for (const { messageId } of [a.message, twin]) {
			await messageLabel.apply({
				messageId,
				labelId: "label",
				accountConfigId,
			});
		}

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);
		const lastOf = (type: string) =>
			a.w.queued().findLast((body) => body.type === type) as never;
		await handleMessageDelete(lastOf("MESSAGE_DELETE"), a.w.ctx(), 1);
		await handlePlacementMovePush(lastOf("PLACEMENT_MOVE_PUSH"), a.w.ctx(), 1);

		assert.equal(await a.w.row(twin.messageId), undefined);
		const labelsOf = async ({ messageId }: SeededMessage) =>
			(await messageLabel.listByMessageId(messageId)).length;
		assert.equal(await labelsOf(a.message), 0);
		assert.equal(await labelsOf(twin), 1);
	});

	it("shows the other row again when the server refuses the erase", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Trash", eml({ Subject: "marked" }), {
			flags: ["\\Deleted"],
		});

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);

		assert.equal(inTrash(a), true);
		assert.equal((await a.w.row(twin.messageId))?.status, MessageStatus.active);
	});

	it("asks the same proof of the second row, and erases the mail after a rebuild", async () => {
		const a = await arrange();
		const { messageId, uid } = a.other;
		await a.w.client.message.renumberUids(a.trash.mailboxId, [
			{ messageId, uid, newUid: a.message.uid },
		]);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);

		assert.equal(inTrash(a), true);
		assert.equal((await a.w.row(messageId))?.status, MessageStatus.active);
		await a.w.sync(a.trash.mailboxId);
		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);
		assert.deepEqual(a.w.imap.uids("Trash"), [uid]);
		assert.equal((await a.w.row(messageId))?.uid, uid);
	});
});

describe("an erase that was cut off", () => {
	const dropped = new Error("connection dropped");

	it("is finished by the next delivery of the same Empty Trash", async () => {
		const a = await arrange();
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);

		await handleEmptyTrash(event, a.w.ctx());

		assert.deepEqual(a.w.imap.uids("Trash"), []);
		assert.equal(await a.w.row(a.message.messageId), undefined);
	});

	const label = async (a: Arranged, { messageId }: SeededMessage) =>
		a.w.client.messageLabel.apply({
			messageId,
			labelId: "label",
			accountConfigId: a.w.account.accountConfigId,
		});

	/** What another mail program does, unseen by Remit. */
	const takeToInbox = (
		a: Arranged,
		{ uid, messageIdHeader }: SeededMessage,
	) => {
		a.w.imap.expunge("Trash", uid);
		return a.w.imap.deliver("INBOX", mail(messageIdHeader));
	};

	/** Runs every search that was asked for since the last time. */
	const searches = (a: Arranged) => {
		let at = 0;
		return async (): Promise<number> => {
			let ran = 0;
			for (; at < a.w.queued().length; at += 1) {
				const event = a.w.queued()[at];
				if (event.type !== "PLACEMENT_MOVE_PUSH") continue;
				await handlePlacementMovePush(
					event as never as PlacementMovePushEvent,
					a.w.ctx(),
					1,
				);
				ran += 1;
			}
			return ran;
		};
	};

	it("leaves nothing in Trash when the job stopped between the erase and its rows, also of a labelled mail with a copy", async (t) => {
		const a = await arrange();
		const search = searches(a);
		await label(a, a.message);
		await label(a, a.other);
		a.w.imap.deliver("INBOX", mail(a.other.messageIdHeader));
		await a.w.sync(a.inbox.mailboxId);
		const event = await press(a);
		const { message } = a.w.client;
		t.mock.method(
			message,
			"deleteErased",
			async () => {
				throw dropped;
			},
			{ times: 1 },
		);
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		assert.deepEqual(a.w.imap.uids("Trash"), []);
		assert.ok(await a.w.row(a.message.messageId));

		await handleEmptyTrash(event, a.w.ctx());

		assert.equal(await search(), 1);
		assert.deepEqual(await message.listAllByMailbox(a.trash.mailboxId), []);
		const copies = await message.listAllByMailbox(a.inbox.mailboxId);
		assert.equal(copies.length, 1);
		assert.deepEqual(
			await a.w.client.messageLabel.listByMessageId(copies[0].messageId),
			[],
		);
		await handleEmptyTrash(event, a.w.ctx());
		assert.equal(await search(), 0);
	});

	it("follows a mail that it did not erase, and that another program took meanwhile", async () => {
		const a = await arrange();
		const search = searches(a);
		await label(a, a.message);
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		const uid = takeToInbox(a, a.message);

		await handleEmptyTrash(event, a.w.ctx());
		assert.equal(await search(), 1);

		const row = await a.w.row(a.message.messageId);
		assert.deepEqual([row?.mailboxId, row?.uid], [a.inbox.mailboxId, uid]);
		assert.equal(row?.status, MessageStatus.active);
		assert.equal(await a.w.row(a.other.messageId), undefined);
	});

	it("asks for the search again when the job stopped before it did", async () => {
		const a = await arrange();
		const search = searches(a);
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		a.w.imap.empty("Trash");
		a.w.refuseSends(dropped);
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		a.w.refuseSends(undefined);
		// The queue of the test also keeps what it refused.
		a.w.queue.sent.length = 0;

		await handleEmptyTrash(event, a.w.ctx());

		assert.equal(await search(), 1);
		assert.equal(await a.w.row(a.message.messageId), undefined);
		assert.equal(await a.w.row(a.other.messageId), undefined);
	});

	it("clears the rest when the search is cut off too, by its next delivery or by a later round", async (t) => {
		const a = await arrange();
		const late = await a.w.message(a.trash);
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		a.w.imap.empty("Trash");
		await handleEmptyTrash(event, a.w.ctx());
		const { message } = a.w.client;
		const remove = message.deleteIfPlacement.bind(message);
		const cutOffAfterOne = () => {
			let removed = 0;
			return t.mock.method(
				message,
				"deleteIfPlacement",
				async (...args: Parameters<typeof remove>) => {
					removed += 1;
					if (removed > 1) throw dropped;
					return remove(...args);
				},
			);
		};
		const left = async () =>
			(await message.listAllByMailbox(a.trash.mailboxId)).length;
		const search = lastQueued<PlacementMovePushEvent>(a);

		const first = cutOffAfterOne();
		await assert.rejects(
			handlePlacementMovePush(search, a.w.ctx(), 1),
			dropped,
		);
		first.mock.restore();
		assert.equal(await left(), 2);
		const second = cutOffAfterOne();
		await assert.rejects(
			handlePlacementMovePush(search, a.w.ctx(), 2),
			dropped,
		);
		second.mock.restore();
		assert.equal(await left(), 1);

		// Nobody delivers that search again. A round of the folder looks twice.
		for (const isSecondLook of [false, true]) {
			await syncMessages(
				{
					type: "SYNC_MESSAGES",
					eventId: "round",
					timestamp: Date.now(),
					accountId: a.w.account.accountId,
					mailboxId: a.trash.mailboxId,
					isSecondLook,
				},
				a.w.ctx(),
			);
		}
		await handlePlacementMovePush(lastQueued(a), a.w.ctx(), 1);
		assert.equal(await left(), 0);
		assert.equal(await a.w.row(late.messageId), undefined);
	});

	it("clears it also where the server doesn't show every mail", async () => {
		const a = await arrange();
		const search = searches(a);
		await a.w.folder("[Gmail]/Drafts");
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);
		a.w.imap.empty("Trash");

		await handleEmptyTrash(event, a.w.ctx());

		await search();
		assert.equal(await a.w.row(a.message.messageId), undefined);
		assert.equal(await a.w.row(a.other.messageId), undefined);
	});

	it("removes only the rows that still stand in Trash when two deliveries overlap", async () => {
		const a = await arrange();
		const search = searches(a);
		await label(a, a.message);
		const event = await press(a);
		const copy = a.w.imap.deliver("INBOX", mail(a.message.messageIdHeader));
		const scope = a.w.scope();
		const connection = await scope.getConnection();
		const erase = connection.deleteMessages;
		connection.deleteMessages = async (uids) => {
			connection.deleteMessages = erase;
			const answer = await erase(uids);
			await handleEmptyTrash(event, a.w.ctx());
			await search();
			await a.w.sync(a.inbox.mailboxId);
			return answer;
		};

		await handleEmptyTrash(
			event,
			a.w.ctx({ pool: a.w.connectVia(() => scope) }),
		);

		const row = await a.w.row(a.message.messageId);
		assert.deepEqual([row?.mailboxId, row?.uid], [a.inbox.mailboxId, copy]);
		assert.deepEqual(
			await a.w.client.message.listAllByMailbox(a.trash.mailboxId),
			[],
		);
	});

	it("keeps a mail that a second delivery followed to its new folder while the first one still ran", async () => {
		const a = await arrange();
		const search = searches(a);
		const event = await press(a);
		const slow = await interrupted(a, async () => {
			takeToInbox(a, a.message);
			await handleEmptyTrash(event, a.w.ctx());
			await search();
		});

		await handleEmptyTrash(event, slow);

		const row = await a.w.row(a.message.messageId);
		assert.equal(row?.mailboxId, a.inbox.mailboxId);
		assert.equal(await a.w.row(a.other.messageId), undefined);
	});

	it("stays out of reach until the server answers, and the scheduler has it finished", async () => {
		const a = await arrange();
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);

		assert.equal(await tryMoveOut(a), undefined);
		const redriven = await redrive(a);
		const claimed = await a.w.row(a.message.messageId);
		assert.equal(claimed?.syncStatus, MessageSyncStatus.synced);
		for (const erase of redriven) await deliver(a, erase);

		assert.deepEqual(a.w.imap.uids("Trash"), []);
		assert.equal(await a.w.row(a.message.messageId), undefined);
		assert.equal(await a.w.row(a.other.messageId), undefined);
	});

	it("keeps the label of a mail that nothing recognises when the scheduler has it finished", async () => {
		const a = await arrange();
		const { messageId } = await a.w.message(a.trash, { messageIdHeader: "" });
		const { accountConfigId } = a.w.account;
		const { messageLabel } = a.w.client;
		await messageLabel.apply({ messageId, labelId: "label", accountConfigId });
		const event = await press(a);
		a.w.imap.failNext.EXPUNGE = dropped;
		await assert.rejects(handleEmptyTrash(event, a.w.ctx()), dropped);

		for (const erase of await redrive(a)) await deliver(a, erase);

		assert.equal(await a.w.row(messageId), undefined);
		assert.equal((await messageLabel.listByMessageId(messageId)).length, 1);
	});

	it("stays out of reach after the last attempt of a permanent delete", async () => {
		const a = await arrange();
		const event = await eraseOne(a);
		a.w.imap.failNext.EXPUNGE = dropped;

		await handleMessageDelete(event, a.w.ctx(), 3);

		assert.equal(await tryMoveOut(a), undefined);
		for (const erase of await redrive(a)) await deliver(a, erase);
		assert.equal(inTrash(a), false);
		assert.equal(await a.w.row(a.message.messageId), undefined);
	});

	it("ends when the server refuses it, and the mail can be moved again", async () => {
		const a = await arrange();
		const event = await eraseOne(a);
		a.w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Trash");

		await handleMessageDelete(event, a.w.ctx(), 3);

		await handleMessageMove(await moveOut(a), a.w.ctx(), 1);
		assert.equal(arrivals(a), 1);
	});
});

describe("a mail whose second row has another number", () => {
	const numbers: Record<string, (a: Arranged) => number> = {
		"no number": () => 0,
		"a number that Trash never gave out": () => 99,
		"the number of another mail": (a) => a.other.uid,
	};
	const erases: Record<
		string,
		{
			request: (a: Arranged) => Promise<unknown>;
			run: (event: unknown, ctx: ProcessContext) => Promise<void>;
		}
	> = {
		"Empty Trash": {
			request: press,
			run: (event, ctx) => handleEmptyTrash(event as EmptyTrashEvent, ctx),
		},
		"a permanent delete": {
			request: (a) => eraseOne(a),
			run: (event, ctx) =>
				handleMessageDelete(event as MessageDeleteEvent, ctx, 1),
		},
	};

	const addStray = async (
		a: Arranged,
		number: (a: Arranged) => number,
	): Promise<SeededMessage> => {
		const twin = await addTwin(a);
		const { messageId } = twin;
		await a.w.client.message.renumberUids(a.trash.mailboxId, [
			{ messageId, uid: a.message.uid, newUid: number(a) },
		]);
		return twin;
	};

	for (const [numbered, number] of Object.entries(numbers)) {
		for (const [name, { request, run }] of Object.entries(erases)) {
			it(`arrives where that row is moved to, before or after ${name} (${numbered})`, async () => {
				for (const isMoveFirst of [true, false]) {
					const a = await arrange();
					const move = await moveOut(a, await addStray(a, number));
					const event = await request(a);

					if (isMoveFirst) await handleMessageMove(move, a.w.ctx(), 1);
					await run(event, a.w.ctx());
					if (!isMoveFirst) await handleMessageMove(move, a.w.ctx(), 1);

					assert.equal(arrivals(a), 1);
					assert.equal(arrivals(a, a.other), 0);
				}
			});

			it(`arrives where that row is copied to, before or after ${name} (${numbered})`, async () => {
				for (const isCopyFirst of [true, false]) {
					const a = await arrange();
					const copy = await copyOut(a, await addStray(a, number));
					const event = await request(a);

					if (isCopyFirst) await handleMessageCopy(copy, a.w.ctx(), 1);
					await run(event, a.w.ctx());
					if (!isCopyFirst) await handleMessageCopy(copy, a.w.ctx(), 1);

					assert.equal(arrivals(a), 1);
					assert.equal(arrivals(a, a.other), 0);
				}
			});

			it(`is erased by ${name} when nothing needs it (${numbered})`, async () => {
				const a = await arrange();
				const twin = await addStray(a, number);
				let move: MessageMoveEvent | undefined;

				await run(
					await request(a),
					await interrupted(a, async () => {
						move = await moveOut(a, twin).catch((error: unknown) => {
							if (error instanceof MessagePlacementUnsettledError) {
								return undefined;
							}
							throw error;
						});
					}),
				);

				assert.equal(move, undefined);
				assert.equal(inTrash(a), false);
			});
		}
	}

	const takers: Record<
		string,
		(a: Arranged, row: SeededMessage) => Promise<void>
	> = {
		"is deleted": async (a, { messageId }) => {
			const { accountConfigId, accountId } = a.w.account;
			await a.w.client.messageMove.deleteMessage(
				accountConfigId,
				messageId,
				accountId,
			);
			await handleMessageDelete(lastQueued(a), a.w.ctx(), 1);
		},
		"is filed there": async (a, { messageId }) => {
			const { accountConfigId, accountId } = a.w.account;
			await new PlacementMoveService({
				messageService: a.w.client.message,
				markerService: a.w.client.placementMove,
				addressService: a.w.client.address,
				mailboxSpecialUseService: a.w.client.mailboxSpecialUse,
				mailboxService: a.w.client.mailbox,
				queue: a.w.client.queues.messageManagement,
			}).moveMessage(
				accountConfigId,
				messageId,
				a.trash.mailboxId,
				accountId,
				a.inbox.mailboxId,
			);
			await handlePlacementMovePush(lastQueued(a), a.w.ctx(), 1);
		},
	};
	for (const [name, take] of Object.entries(takers)) {
		for (const [numbered, number] of Object.entries(numbers)) {
			it(`arrives in Trash when that row ${name} (${numbered})`, async () => {
				const a = await arrange();
				const message = await a.w.message(a.inbox);
				const other = await a.w.message(a.inbox);
				const twin = await addTwin(a, message, a.inbox);
				await a.w.client.message.renumberUids(a.inbox.mailboxId, [
					{
						messageId: twin.messageId,
						uid: message.uid,
						newUid: number({ ...a, other }),
					},
				]);

				await take(a, twin);

				assert.equal(inTrash(a, message), true);
				assert.equal(arrivals(a, message), 0);
				assert.equal(arrivals(a, other), 1);
			});
		}
	}

	it("is copied once when the first try loses its connection", async () => {
		for (const isLanded of [true, false]) {
			const a = await arrange();
			const copy = await copyOut(
				a,
				await addStray(a, (arranged) => arranged.other.uid),
			);
			const connection = a.w.imap.connection();
			const { copyMessages } = connection;
			connection.copyMessages = async (...asked) => {
				if (isLanded) await copyMessages(...asked);
				throw new Error("connection lost");
			};
			const pool = a.w.connectVia(() => ({
				getConnection: async () => connection,
				disconnect: async () => {},
			}));

			await assert.rejects(handleMessageCopy(copy, a.w.ctx({ pool }), 1));
			await handleMessageCopy(copy, a.w.ctx(), 2);

			assert.equal(arrivals(a), 1);
			assert.equal(arrivals(a, a.other), 0);
		}
	});

	it("lists the other mail again", async () => {
		const a = await arrange();
		const { messageId } = a.other;
		const twin = await addStray(a, (arranged) => arranged.other.uid);
		await a.w.client.message.delete(messageId, "MayReturn");

		await handleMessageMove(await moveOut(a, twin), a.w.ctx(), 1);
		await a.w.sync(a.trash.mailboxId);
		await a.w.sync(a.trash.mailboxId);

		const [listed] = await a.w.client.message.listByUids(a.trash.mailboxId, [
			a.other.uid,
		]);
		assert.ok(listed);
	});

	it("leaves the other of two equal mails alone when another program took this one", async () => {
		const a = await arrange();
		const { messageIdHeader } = a.message;
		const equal = await a.w.message(a.trash, { messageIdHeader });
		a.w.imap.expunge("Trash", a.message.uid);

		await handleMessageMove(await moveOut(a), a.w.ctx(), 1);

		assert.deepEqual(a.w.imap.uids("Trash", messageIdHeader), [equal.uid]);
		assert.equal(arrivals(a), 0);
	});

	for (const [name, { request, run }] of Object.entries(erases)) {
		it(`keeps the row of an equal mail that another program took, through ${name}`, async () => {
			const a = await arrange();
			const { messageIdHeader } = a.message;
			const equal = await a.w.message(a.trash, { messageIdHeader });
			const event = await request(a);
			a.w.imap.expunge("Trash", equal.uid);

			await run(event, a.w.ctx());

			assert.equal(inTrash(a), false);
			const row = await a.w.row(equal.messageId);
			assert.equal(row?.status, MessageStatus.active);
			assert.equal(row?.uid, equal.uid);
		});
	}

	it("erases one of two equal mails, and keeps the one that is moved", async () => {
		const a = await arrange();
		const { messageIdHeader } = a.message;
		const equal = await a.w.message(a.trash, { messageIdHeader });
		const move = await moveOut(a, equal);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);

		assert.deepEqual(a.w.imap.uids("Trash", messageIdHeader), [equal.uid]);
		await handleMessageMove(move, a.w.ctx(), 1);
		assert.equal(arrivals(a), 1);
	});
});

describe("the claim of a mail", () => {
	/** In a later millisecond than the last write, or the claim can't see it. */
	const categorize = async (a: Arranged, { messageId }: SeededMessage) => {
		const written = (await a.w.row(messageId))?.updatedAt ?? 0;
		while (Date.now() <= written);
		await a.w.client.message.update(messageId, {
			category: MessageCategory.newsletter,
		});
	};

	it("leaves out a mail on its way into the folder that has the same number elsewhere", async () => {
		const a = await arrange();
		const coming = await a.w.message(a.inbox);
		assert.equal(coming.uid, a.message.uid);
		const { accountConfigId, accountId } = a.w.account;
		await a.w.client.messageMove.moveMessage(
			accountConfigId,
			coming.messageId,
			a.trash.mailboxId,
			accountId,
			a.inbox.mailboxId,
		);

		await handleMessageDelete(await eraseOne(a), a.w.ctx(), 1);

		assert.equal(inTrash(a), false);
		assert.equal(
			(await a.w.row(coming.messageId))?.status,
			MessageStatus.moving,
		);
	});

	it("is tried again when a permanent delete was overtaken by a category", async () => {
		const a = await arrange();
		const event = await eraseOne(a);
		beforeNext(a.w.client.message, "claimForErase", () =>
			categorize(a, a.message),
		);

		await handleMessageDelete(event, a.w.ctx(), 1);

		assert.equal(inTrash(a), false);
	});

	it("is tried again with both rows of a mail", async () => {
		const a = await arrange();
		const twin = await addTwin(a);
		const event = await press(a);
		beforeNext(a.w.client.message, "claimForErase", () => categorize(a, twin));

		await handleEmptyTrash(event, a.w.ctx());

		assert.equal(inTrash(a), false);
	});

	it("stops after ten tries, and erases only what it claimed", async () => {
		const a = await arrange();
		const event = await press(a);
		const { message } = a.w.client;
		let tries = 0;
		const claim = message.claimForErase.bind(message);
		message.claimForErase = async (mailboxId, rows) => {
			tries += 1;
			await categorize(a, a.message);
			return claim(mailboxId, rows);
		};

		await handleEmptyTrash(event, a.w.ctx());

		assert.equal(tries, 10);
		assert.equal(inTrash(a), true);
		assert.equal(inTrash(a, a.other), false);
	});
});
