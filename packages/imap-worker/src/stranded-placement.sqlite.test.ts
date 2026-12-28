/**
 * A move whose event dies must not leave its row `moving`, and a row already
 * left there must be re-driven to whatever the server says (imap-mutations R1).
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	PlacementMoveService,
	REFUSED_SYNC_STATUS,
} from "@remit/mailbox-service";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type {
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
} from "./events.js";
import { handleMessageDelete } from "./handlers/message-delete.js";
import { handleMessageMove } from "./handlers/message-move.js";
import { handlePlacementMovePush } from "./handlers/placement-move-push.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
	type StrandedPlacementEvent,
} from "./scheduler/stranded-placement-redrive.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "./test-helpers/test-world.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	notifications: MailboxItem;
	trash: MailboxItem;
	siblingTravel: MailboxItem;
	message: SeededMessage;
	seededSyncStatus: MessageItem["syncStatus"] | undefined;
}

const arrange = async (
	seedIn: "inbox" | "trash" = "inbox",
	options: { unnamed?: boolean } = {},
): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const notifications = await w.folder("INBOX/Notifications");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const siblingTravel = await w.siblingFolder("INBOX/Travel");
	const seed = options.unnamed ? w.unnamedMessage : w.message;
	const message = await seed(seedIn === "inbox" ? inbox : trash);
	const seeded = await w.row(message.messageId);
	return {
		w,
		inbox,
		notifications,
		trash,
		siblingTravel,
		message,
		seededSyncStatus: seeded?.syncStatus,
	};
};

const placementMover = (w: World): PlacementMoveService =>
	new PlacementMoveService({
		messageService: w.client.message,
		markerService: w.client.placementMove,
		addressService: w.client.address,
		mailboxSpecialUseService: w.client.mailboxSpecialUse,
		mailboxService: w.client.mailbox,
		queue: w.client.queues.messageManagement,
	});

const placementOf = async (a: Arranged) => {
	const row = await a.w.row(a.message.messageId);
	const [listing] = await a.w.threadRows(a.message.messageId);
	return {
		status: row?.status,
		syncStatus: row?.syncStatus,
		mailboxId: row?.mailboxId,
		uid: row?.uid,
		listedIn: listing?.mailboxId,
		listedDeleted: listing?.isDeleted,
	};
};

const backIn = (a: Arranged, mailbox: MailboxItem) => ({
	status: MessageStatus.active,
	syncStatus: MessageSyncStatus.synced,
	mailboxId: mailbox.mailboxId,
	uid: a.message.uid,
	listedIn: mailbox.mailboxId,
	listedDeleted: false,
});

/** As the sync left it, before any mutation touched it. */
const untouched = (a: Arranged, mailbox: MailboxItem) => ({
	...backIn(a, mailbox),
	syncStatus: a.seededSyncStatus,
});

const gone = {
	status: undefined,
	syncStatus: undefined,
	mailboxId: undefined,
	uid: undefined,
	listedIn: undefined,
	listedDeleted: undefined,
};

const queueRefuses = (w: World): void => {
	w.queue.answer(async () => {
		throw new Error("queue unreachable");
	});
};

const queueTakes = (w: World): void => {
	w.queue.answer(async () => ({}));
	w.queue.refuse([]);
};

const redriveLater = async (
	a: Arranged,
	byMillis = STRANDED_PLACEMENT_AFTER_MILLIS + 60_000,
): Promise<StrandedPlacementEvent[]> => {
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
		Date.now() + byMillis,
	);
	return emitted;
};

const stamped = <T>(event: StrandedPlacementEvent | undefined): T => {
	if (!event) throw new Error("nothing was re-driven");
	return { ...event, eventId: randomUUID(), timestamp: Date.now() } as T;
};

/**
 * The state the producer wrote before it checked whose folder it was filing
 * into, and which the production rows still carry.
 */
const strandForeignFiling = async (
	a: Arranged,
	marker: "with-marker" | "marker-dropped",
): Promise<void> => {
	const { w, message, inbox, siblingTravel } = a;
	if (marker === "with-marker") {
		await w.client.placementMove.put({
			messageId: message.messageId,
			accountId: w.account.accountId,
			accountConfigId: w.account.accountConfigId,
			sourceMailboxId: inbox.mailboxId,
			destinationMailboxId: siblingTravel.mailboxId,
		});
	}
	await w.client.message.transitionPlacement(
		message.messageId,
		{
			status: MessageStatus.active,
			mailboxId: inbox.mailboxId,
			uid: message.uid,
		},
		{
			mailboxId: siblingTravel.mailboxId,
			status: MessageStatus.moving,
			syncStatus: MessageSyncStatus.pending,
			abandonedMutation: MessageMutation.none,
			originalMailboxId: inbox.mailboxId,
			originalUid: message.uid,
		},
	);
	const listing = await w.client.threadMessage.getByMessageId(
		w.account.accountConfigId,
		message.messageId,
	);
	await w.client.threadMessage.update(
		listing.accountConfigId,
		listing.threadMessageId,
		{ mailboxId: siblingTravel.mailboxId },
		{
			composites: {
				sentDate: listing.sentDate,
				mailboxId: listing.mailboxId,
				isRead: listing.isRead,
				isDeleted: listing.isDeleted,
				hasStars: listing.hasStars,
				hasAttachment: listing.hasAttachment,
			},
		},
	);
};

describe("a move whose event dies leaves no row moving", () => {
	it("refuses a filing into another account's folder before any local write", async () => {
		const a = await arrange();

		const outcome = await placementMover(a.w).moveMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.siblingTravel.mailboxId,
			a.w.account.accountId,
			a.inbox.mailboxId,
		);

		assert.equal(outcome, "refused");
		assert.deepEqual(await placementOf(a), untouched(a, a.inbox));
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
		assert.deepEqual(
			a.w.queued().filter((event) => event.type === "PLACEMENT_MOVE_PUSH"),
			[],
		);
	});

	it("hands back a user move whose event the queue never took", async () => {
		const a = await arrange();
		queueRefuses(a.w);

		await assert.rejects(
			a.w.client.messageMove.moveMessage(
				a.w.account.accountConfigId,
				a.message.messageId,
				a.notifications.mailboxId,
				a.w.account.accountId,
				a.inbox.mailboxId,
			),
			/queue unreachable/,
		);

		assert.deepEqual(await placementOf(a), backIn(a, a.inbox));
	});

	it("hands back a move to Trash whose batch entry the queue refused", async () => {
		const a = await arrange();
		a.w.queue.refuse([0]);

		await assert.rejects(
			a.w.client.messageMove.deleteMessages(
				a.w.account.accountConfigId,
				[a.message.messageId],
				a.w.account.accountId,
			),
			/refused 1 of 1/,
		);

		assert.deepEqual(await placementOf(a), backIn(a, a.inbox));
	});

	it("hands back a permanent delete whose batch send failed", async () => {
		const a = await arrange();
		queueRefuses(a.w);

		await assert.rejects(
			a.w.client.messageMove.deleteMessages(
				a.w.account.accountConfigId,
				[a.message.messageId],
				a.w.account.accountId,
				{ permanent: true },
			),
			/queue unreachable/,
		);

		assert.deepEqual(await placementOf(a), backIn(a, a.inbox));
		assert.deepEqual(await redriveLater(a), [], "nothing is left deleting");
	});

	it("puts Trash back when the queue never took its Empty Trash", async () => {
		const a = await arrange("trash");
		queueRefuses(a.w);

		await assert.rejects(
			a.w.client.messageMove.emptyTrash(
				a.w.account.accountConfigId,
				a.w.account.accountId,
			),
			/queue unreachable/,
		);

		assert.deepEqual(await placementOf(a), untouched(a, a.trash));
	});

	it("leaves a row already being deleted as it was when Empty Trash never left", async () => {
		const a = await arrange("trash");
		await a.w.client.message.transitionPlacement(
			a.message.messageId,
			{ status: MessageStatus.active, mailboxId: a.trash.mailboxId },
			{ status: MessageStatus.deleting, syncStatus: MessageSyncStatus.failed },
		);
		const listing = await a.w.client.threadMessage.getByMessageId(
			a.w.account.accountConfigId,
			a.message.messageId,
		);
		await a.w.client.threadMessage.update(
			listing.accountConfigId,
			listing.threadMessageId,
			{ isDeleted: true },
			{
				composites: {
					sentDate: listing.sentDate,
					mailboxId: listing.mailboxId,
					isRead: listing.isRead,
					isDeleted: listing.isDeleted,
					hasStars: listing.hasStars,
					hasAttachment: listing.hasAttachment,
				},
			},
		);
		queueRefuses(a.w);

		await assert.rejects(
			a.w.client.messageMove.emptyTrash(
				a.w.account.accountConfigId,
				a.w.account.accountId,
			),
			/queue unreachable/,
		);

		assert.deepEqual(await placementOf(a), {
			status: MessageStatus.deleting,
			syncStatus: MessageSyncStatus.failed,
			mailboxId: a.trash.mailboxId,
			uid: a.message.uid,
			listedIn: a.trash.mailboxId,
			listedDeleted: true,
		});
	});

	it("reports both the queue's error and a hand-back that failed", async () => {
		const a = await arrange();
		queueRefuses(a.w);
		const repo = a.w.client.message;
		const original = repo.transitionPlacement;
		let calls = 0;
		repo.transitionPlacement = async (...args) => {
			calls += 1;
			if (calls > 1) throw new Error("SQLITE_BUSY");
			return original.apply(repo, args);
		};

		await assert
			.rejects(
				a.w.client.messageMove.moveMessage(
					a.w.account.accountConfigId,
					a.message.messageId,
					a.notifications.mailboxId,
					a.w.account.accountId,
					a.inbox.mailboxId,
				),
				(error: unknown) => {
					assert.ok(error instanceof AggregateError);
					assert.deepEqual(
						error.errors.map((inner: Error) => inner.message),
						["queue unreachable", "SQLITE_BUSY"],
					);
					return true;
				},
			)
			.finally(() => {
				repo.transitionPlacement = original;
			});
	});
});

describe("the reconcile re-drives a move or delete already stranded", () => {
	it("re-sends the push for a filing whose push was never queued", async () => {
		const a = await arrange();
		queueRefuses(a.w);
		await assert.rejects(
			placementMover(a.w).moveMessage(
				a.w.account.accountConfigId,
				a.message.messageId,
				a.notifications.mailboxId,
				a.w.account.accountId,
				a.inbox.mailboxId,
			),
		);
		assert.equal(
			(await a.w.client.placementMove.find(a.message.messageId))?.state,
			"pending",
		);

		assert.deepEqual(await redriveLater(a), [
			{
				type: "PLACEMENT_MOVE_PUSH",
				accountId: a.w.account.accountId,
				accountConfigId: a.w.account.accountConfigId,
				messageId: a.message.messageId,
				triedBefore: true,
			},
		]);
	});

	it("files a stranded move on the server through the move it re-sends", async () => {
		const a = await arrange();
		queueTakes(a.w);
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.notifications.mailboxId,
			a.w.account.accountId,
			a.inbox.mailboxId,
		);

		const [move] = await redriveLater(a);
		assert.equal(move?.type, "MESSAGE_MOVE");
		await handleMessageMove(stamped<MessageMoveEvent>(move), a.w.ctx(), 1);

		const settled = await a.w.row(a.message.messageId);
		assert.equal(settled?.status, MessageStatus.active);
		assert.equal(settled?.mailboxId, a.notifications.mailboxId);
		assert.equal(
			a.w.imap.uids(a.notifications.fullPath).includes(settled?.uid ?? -1),
			true,
		);
	});

	it("hands back a foreign filing through the push it re-sends", async () => {
		const a = await arrange();
		await strandForeignFiling(a, "with-marker");

		const [push] = await redriveLater(a);
		assert.equal(push?.type, "PLACEMENT_MOVE_PUSH");
		await handlePlacementMovePush(
			stamped<PlacementMovePushEvent>(push),
			a.w.ctx(),
			1,
		);

		assert.deepEqual(await placementOf(a), {
			...backIn(a, a.inbox),
			syncStatus: MessageSyncStatus.failed,
		});
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("re-sends a move for a foreign filing whose marker is gone, and the move hands it back", async () => {
		const a = await arrange();
		await strandForeignFiling(a, "marker-dropped");

		const emitted = await redriveLater(a);
		assert.deepEqual(emitted, [
			{
				type: "MESSAGE_MOVE",
				schemaVersion: 3,
				accountId: a.w.account.accountId,
				messageId: a.message.messageId,
				sourceMailboxId: a.inbox.mailboxId,
				destinationMailboxId: a.siblingTravel.mailboxId,
				uid: a.message.uid,
				triedBefore: true,
			},
		]);

		await handleMessageMove(
			stamped<MessageMoveEvent>(emitted[0]),
			a.w.ctx(),
			1,
		);

		assert.deepEqual(await placementOf(a), backIn(a, a.inbox));
	});

	it("hands a filing back when its source folder is gone", async () => {
		const a = await arrange();
		await strandForeignFiling(a, "with-marker");
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inbox.mailboxId);

		await handlePlacementMovePush(
			stamped<PlacementMovePushEvent>({
				type: "PLACEMENT_MOVE_PUSH",
				accountId: a.w.account.accountId,
				accountConfigId: a.w.account.accountConfigId,
				messageId: a.message.messageId,
			}),
			a.w.ctx(),
			1,
		);

		assert.deepEqual(await placementOf(a), {
			...backIn(a, a.inbox),
			syncStatus: MessageSyncStatus.failed,
		});
		assert.equal(
			await a.w.client.placementMove.find(a.message.messageId),
			null,
		);
	});

	it("re-sends the delete for a move to Trash whose event was lost", async () => {
		const a = await arrange();
		queueTakes(a.w);
		await a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.message.messageId],
			a.w.account.accountId,
		);

		assert.deepEqual(await redriveLater(a), [
			{
				type: "MESSAGE_DELETE",
				schemaVersion: 3,
				accountId: a.w.account.accountId,
				messageId: a.message.messageId,
				mailboxId: a.inbox.mailboxId,
				uid: a.message.uid,
				operation: "move_to_trash",
				destinationMailboxId: a.trash.mailboxId,
				triedBefore: true,
			},
		]);
	});

	const permanentlyDeleted = (a: Arranged) => {
		queueTakes(a.w);
		return a.w.client.messageMove.deleteMessages(
			a.w.account.accountConfigId,
			[a.message.messageId],
			a.w.account.accountId,
			{ permanent: true },
		);
	};

	const eraseEvent = (a: Arranged, mailbox: MailboxItem) => ({
		type: "MESSAGE_DELETE",
		schemaVersion: 3,
		accountId: a.w.account.accountId,
		messageId: a.message.messageId,
		mailboxId: mailbox.mailboxId,
		uid: a.message.uid,
		operation: "permanent_delete",
		triedBefore: true,
	});

	it("erases by the re-sent event of a permanent delete whose own was lost", async () => {
		const a = await arrange();
		await permanentlyDeleted(a);

		const events = await redriveLater(a);
		assert.deepEqual(events, [
			{ ...eraseEvent(a, a.inbox), uidValidity: a.inbox.uidValidity },
		]);
		await handleMessageDelete(
			stamped<MessageDeleteEvent>(events[0]),
			a.w.ctx(),
			1,
		);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		assert.deepEqual(await placementOf(a), gone);
	});

	/** A local write fails after the mark, and so does taking the mark back. */
	const databaseFailsHalfway = (a: Arranged): void => {
		const { message, threadMessage } = a.w.client;
		beforeNext(threadMessage, "update", async () => {
			beforeNext(message, "transitionPlacement", async () => {
				throw new Error("SQLITE_BUSY");
			});
			throw new Error("SQLITE_BUSY");
		});
	};

	const changes = {
		move: ({ w, message, notifications }: Arranged) =>
			w.client.messageMove.moveMessages(
				w.account.accountConfigId,
				[message.messageId],
				notifications.mailboxId,
				w.account.accountId,
			),
		"move to Trash": ({ w, message }: Arranged) =>
			w.client.messageMove.deleteMessages(
				w.account.accountConfigId,
				[message.messageId],
				w.account.accountId,
			),
		erase: ({ w, message }: Arranged) =>
			w.client.messageMove.deleteMessages(
				w.account.accountConfigId,
				[message.messageId],
				w.account.accountId,
				{ permanent: true },
			),
	};

	for (const [name, change] of Object.entries(changes)) {
		it(`still carries out the ${name} that a call reported as delayed`, async () => {
			const a = await arrange();
			queueTakes(a.w);
			databaseFailsHalfway(a);
			const queuedBefore = a.w.queued();

			const { delayedMessageIds } = await change(a);
			assert.deepEqual(delayedMessageIds, [a.message.messageId]);
			assert.deepEqual(a.w.queued(), queuedBefore);
			assert.equal(a.w.imap.uids("INBOX").length, 1);

			const [event] = await redriveLater(a);
			if (event?.type === "MESSAGE_MOVE") {
				await handleMessageMove(stamped<MessageMoveEvent>(event), a.w.ctx(), 1);
			} else {
				await handleMessageDelete(
					stamped<MessageDeleteEvent>(event),
					a.w.ctx(),
					1,
				);
			}

			assert.deepEqual(a.w.imap.uids("INBOX"), []);
			const { status, mailboxId, listedIn, listedDeleted } =
				await placementOf(a);
			if (name === "erase") {
				assert.equal(status, undefined);
				assert.equal(listedIn, undefined);
				return;
			}
			const folder = name === "move" ? a.notifications : a.trash;
			assert.equal(a.w.imap.uids(folder.fullPath).length, 1);
			assert.deepEqual(
				{ status, mailboxId, listedIn, listedDeleted },
				{
					status: MessageStatus.active,
					mailboxId: folder.mailboxId,
					listedIn: folder.mailboxId,
					listedDeleted: false,
				},
			);
		});
	}

	it("lets the worker finish an erase it re-sends in the middle of", async () => {
		const a = await arrange();
		await permanentlyDeleted(a);
		const scope = a.w.scope();
		const connection = await scope.getConnection();
		const expunge = connection.deleteMessages;
		let events: StrandedPlacementEvent[] = [];
		connection.deleteMessages = async (uids) => {
			events = await redriveLater(a);
			return expunge(uids);
		};

		await handleMessageDelete(
			a.w.queued().at(-1) as unknown as MessageDeleteEvent,
			a.w.ctx({ pool: a.w.connectVia(() => scope) }),
			1,
		);
		assert.equal(events.length, 1);
		await handleMessageDelete(
			stamped<MessageDeleteEvent>(events[0]),
			a.w.ctx(),
			1,
		);

		assert.deepEqual(a.w.imap.uids("INBOX"), []);
		assert.deepEqual(await placementOf(a), gone);
	});

	it("gives back what a lost Empty Trash left marked, without erasing", async () => {
		const a = await arrange("trash");
		queueTakes(a.w);
		await a.w.client.messageMove.emptyTrash(
			a.w.account.accountConfigId,
			a.w.account.accountId,
		);

		const events = await redriveLater(a);
		assert.deepEqual(events, [eraseEvent(a, a.trash)]);
		await handleMessageDelete(
			stamped<MessageDeleteEvent>(events[0]),
			a.w.ctx(),
			1,
		);

		assert.equal(a.w.imap.connections, 0);
		assert.deepEqual(a.w.imap.uids("Trash"), [a.message.uid]);
		assert.deepEqual(await placementOf(a), {
			...backIn(a, a.trash),
			syncStatus: REFUSED_SYNC_STATUS,
		});
	});

	it("keeps a lost permanent delete waiting while its folder awaits a cursor rebuild", async () => {
		const a = await arrange();
		await permanentlyDeleted(a);
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});

		assert.deepEqual(await redriveLater(a), []);

		assert.equal((await placementOf(a)).status, MessageStatus.deleting);
	});

	it("passes over a move while a folder it touches awaits a cursor rebuild", async () => {
		const a = await arrange();
		queueTakes(a.w);
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.notifications.mailboxId,
			a.w.account.accountId,
			a.inbox.mailboxId,
		);
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		assert.deepEqual(await redriveLater(a), []);

		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.normal,
		});
		assert.deepEqual(
			(await redriveLater(a)).map((event) => event.type),
			["MESSAGE_MOVE"],
		);
	});

	it("leaves a move inside its budget and a just re-driven move alone", async () => {
		const a = await arrange();
		queueTakes(a.w);
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.notifications.mailboxId,
			a.w.account.accountId,
			a.inbox.mailboxId,
		);

		assert.deepEqual(await redriveLater(a, 0), [], "inside the budget");
		assert.deepEqual(
			(await redriveLater(a)).map((event) => event.type),
			["MESSAGE_MOVE"],
		);
		assert.deepEqual(
			await redriveLater(a, STRANDED_PLACEMENT_AFTER_MILLIS / 2),
			[],
			"a re-driven row waits out the budget again",
		);
		assert.equal(
			(await a.w.row(a.message.messageId))?.status,
			MessageStatus.moving,
		);
	});
});
