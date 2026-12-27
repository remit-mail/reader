/**
 * A move whose event dies must not leave its row `moving`, and a row already
 * left there must be re-driven to whatever the server says (imap-mutations R1).
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { MailboxItem, MessageItem } from "@remit/data-ports";
import { deriveCopyMessageId } from "@remit/data-ports/id";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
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
	MessageCopyEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
} from "./events.js";
import { handleMessageCopy } from "./handlers/message-copy.js";
import { handleMessageDelete } from "./handlers/message-delete.js";
import { handleMessageMove } from "./handlers/message-move.js";
import { handlePlacementMovePush } from "./handlers/placement-move-push.js";
import { syncMessageBody } from "./handlers/sync-message-body.js";
import {
	redriveStrandedPlacements,
	STRANDED_PLACEMENT_AFTER_MILLIS,
	type StrandedPlacementEvent,
} from "./scheduler/stranded-placement-redrive.js";
import {
	mail,
	openStore,
	type SeededMessage,
	unnamedMail,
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

	it("drops the copy row when the queue never took its copy", async () => {
		const a = await arrange();
		queueRefuses(a.w);

		await assert.rejects(
			a.w.client.messageMove.copyMessage(
				a.w.account.accountConfigId,
				a.message.messageId,
				a.notifications.mailboxId,
				a.w.account.accountId,
			),
			/queue unreachable/,
		);

		assert.deepEqual(
			await a.w.client.message.listAllByMailbox(a.notifications.mailboxId),
			[],
		);
		assert.deepEqual(await placementOf(a), untouched(a, a.inbox));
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

describe("a uid-0 copy whose event is gone", () => {
	const strandCopy = async (a: Arranged): Promise<string> => {
		queueTakes(a.w);
		return a.w.client.messageMove.copyMessage(
			a.w.account.accountConfigId,
			a.message.messageId,
			a.notifications.mailboxId,
			a.w.account.accountId,
		);
	};

	const redriveCopy = async (a: Arranged): Promise<void> => {
		const [copy] = await redriveLater(a);
		assert.equal(copy?.type, "MESSAGE_COPY");
		await handleMessageCopy(stamped<MessageCopyEvent>(copy), a.w.ctx(), 1);
	};

	it("binds a copy that did land to the destination's uid, as its one row", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);
		const landedUid = a.w.imap.deliver(
			a.notifications.fullPath,
			mail(a.message.messageIdHeader),
		);

		await redriveCopy(a);

		const copy = await a.w.row(copyId);
		assert.equal(copy?.status, MessageStatus.active);
		assert.equal(copy?.uid, landedUid);
		assert.deepEqual(a.w.imap.commands("COPY"), []);
		assert.deepEqual(a.w.imap.uids(a.notifications.fullPath), [landedUid]);
		assert.deepEqual(
			(
				await a.w.client.message.listAllByMailbox(a.notifications.mailboxId)
			).map((row) => row.messageId),
			[copyId],
		);
		assert.deepEqual(await a.w.threadRows(copyId), [
			{
				mailboxId: a.notifications.mailboxId,
				uid: landedUid,
				isDeleted: false,
			},
		]);
	});

	it("binds the landed copy of a mail without a Message-ID", async () => {
		const a = await arrange("inbox", { unnamed: true });
		const copyId = await strandCopy(a);
		const landedUid = a.w.imap.deliver(a.notifications.fullPath, unnamedMail());

		await redriveCopy(a);

		const copy = await a.w.row(copyId);
		assert.equal(copy?.status, MessageStatus.active);
		assert.equal(copy?.uid, landedUid);
		assert.deepEqual(a.w.imap.uids(a.notifications.fullPath), [landedUid]);
	});

	it("finds the source of a copy in a thread longer than a page", async () => {
		const a = await arrange();
		const source = await a.w.client.threadMessage.getByMessageId(
			a.w.account.accountConfigId,
			a.message.messageId,
		);
		for (let n = 0; n < 101; n += 1) {
			const reply = {
				messageId: `reply-${n}`,
				mailboxId: a.inbox.mailboxId,
				uid: 1000 + n,
			};
			await a.w.client.message.create({
				...reply,
				sequenceNumber: 1000 + n,
				rfc822Size: 1,
				internalDate: source.internalDate + n + 1,
			});
			await a.w.client.threadMessage.create({
				...reply,
				accountConfigId: a.w.account.accountConfigId,
				threadId: source.threadId,
				referenceOrder: n + 1,
				internalDate: source.internalDate + n + 1,
				sentDate: source.sentDate + n + 1,
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
			});
		}
		const copyId = await strandCopy(a);
		const landedUid = a.w.imap.deliver(
			a.notifications.fullPath,
			mail(a.message.messageIdHeader),
		);

		await redriveCopy(a);

		assert.equal((await a.w.row(copyId))?.uid, landedUid);
	});

	it("makes a second copy whose first one moved on", async () => {
		const a = await arrange();
		const firstId = await strandCopy(a);
		await a.w.client.message.updateUid(firstId, 7, a.inbox.mailboxId);
		const secondId = await strandCopy(a);
		assert.notEqual(secondId, firstId);

		await redriveCopy(a);

		const second = await a.w.row(secondId);
		assert.equal(second?.status, MessageStatus.active);
		assert.deepEqual(a.w.imap.uids(a.notifications.fullPath), [second?.uid]);
	});

	it("gives up a copy into a folder that is gone", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);
		a.w.imap.removeFolder(a.notifications.fullPath);
		await a.w.client.mailbox.deleteOnceEmpty(a.notifications);

		await redriveCopy(a);

		assert.equal(await a.w.row(copyId), undefined);
		const original = await a.w.row(a.message.messageId);
		assert.equal(original?.abandonedMutation, MessageMutation.copy);
	});

	it("removes a copy whose source was deleted", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);
		await a.w.client.message.transitionPlacement(
			a.message.messageId,
			{ status: MessageStatus.active },
			{ status: MessageStatus.deleted },
		);

		assert.deepEqual(await redriveLater(a), []);

		assert.equal(await a.w.row(copyId), undefined);
		assert.ok(
			a.w.logs.some(
				(line) =>
					line.fields.alert === "stranded_copy_unresolvable" &&
					line.fields.reason === "source row deleted",
			),
		);
	});

	it("copies once a copy that never landed", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);

		await redriveCopy(a);

		const copy = await a.w.row(copyId);
		assert.equal(copy?.status, MessageStatus.active);
		assert.equal(a.w.imap.commands("COPY").length, 1);
		assert.deepEqual(a.w.imap.uids(a.notifications.fullPath), [copy?.uid]);
		assert.deepEqual(await placementOf(a), {
			...backIn(a, a.inbox),
			syncStatus: a.seededSyncStatus,
		});
	});

	it("removes a copy whose source message is gone everywhere", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);
		await a.w.client.threadMessage.deleteMany(
			(
				await a.w.client.threadMessage.findAllByMessageId(
					a.w.account.accountConfigId,
					a.message.messageId,
				)
			).map((row) => ({
				accountConfigId: row.accountConfigId,
				threadMessageId: row.threadMessageId,
			})),
		);
		await a.w.client.message.delete(a.message.messageId, "MayReturn");

		assert.deepEqual(await redriveLater(a), []);

		assert.equal(await a.w.row(copyId), undefined);
		assert.deepEqual(await a.w.threadRows(copyId), []);
		assert.ok(
			a.w.logs.some(
				(line) =>
					line.level === "error" &&
					line.fields.alert === "stranded_copy_unresolvable" &&
					line.fields.reason === "source row missing" &&
					line.fields.messageId === copyId,
			),
		);
	});

	it("is left alone inside the budget", async () => {
		const a = await arrange();
		const copyId = await strandCopy(a);

		assert.deepEqual(await redriveLater(a, 0), []);

		const copy = await a.w.row(copyId);
		assert.equal(copy?.status, MessageStatus.moving);
		assert.equal(copy?.uid, 0);
	});
});

/**
 * The release before cleared the source of a move when a spam report was undone
 * while the undo still waited, so the row says neither where its mail is nor
 * which folder its UID belongs to.
 */
describe("an undo of a spam report that lost its source", () => {
	const lose = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const projects = await w.folder("Projects");
		const junk = await w.folder("Junk", { specialUse: MailboxSpecialUse.Junk });
		await w.message(junk);
		const own = await w.message(junk);
		await w.client.message.transitionPlacement(
			own.messageId,
			{},
			{
				status: MessageStatus.moving,
				syncStatus: MessageSyncStatus.pending,
				mailboxId: inbox.mailboxId,
				originalMailboxId: null,
				originalUid: null,
				listedAt: { mailboxId: inbox.mailboxId, uid: own.uid },
			},
		);
		/** Another mail, at the number the row has from Junk. */
		const deliverOther = (path: string) =>
			w.imap.deliver(path, mail("<other@example.com>", "other"), {
				uid: own.uid,
			});
		return { w, inbox, projects, junk, own, deliverOther };
	};

	type Lost = Awaited<ReturnType<typeof lose>>;

	const redrive = ({ w }: Lost): Promise<number> =>
		redriveStrandedPlacements(
			{ client: w.client, emit: async () => assert.fail(), log: w.log },
			w.account,
			Date.now() + STRANDED_PLACEMENT_AFTER_MILLIS + 60_000,
		);

	/** It read the folder and the UID off the row and queued a copy of what is there. */
	const copyOfTheReleaseBefore = async ({
		w,
		inbox,
		projects,
		own,
	}: Lost): Promise<MessageCopyEvent> => {
		const { internalDate, rfc822Size } = await w.client.message.get(
			own.messageId,
		);
		const copy = await w.client.message.create({
			messageId: deriveCopyMessageId(own.messageId, projects.mailboxId),
			mailboxId: projects.mailboxId,
			uid: 0,
			sequenceNumber: 0,
			rfc822Size,
			internalDate,
			status: MessageStatus.moving,
			syncStatus: MessageSyncStatus.pending,
		});
		return {
			type: "MESSAGE_COPY",
			eventId: `evt-${own.messageId}`,
			timestamp: Date.now(),
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			accountId: w.account.accountId,
			sourceMessageId: own.messageId,
			newMessageId: copy.messageId,
			sourceMailboxId: inbox.mailboxId,
			destinationMailboxId: projects.mailboxId,
			uid: own.uid,
		};
	};

	it("sends no MOVE for an older event from another folder", async () => {
		const lost = await lose();
		const { w, inbox, projects, own, deliverOther } = lost;
		const other = deliverOther("Projects");
		const before = await w.row(own.messageId);

		await handleMessageMove(
			{
				type: "MESSAGE_MOVE",
				eventId: `evt-${own.messageId}`,
				timestamp: Date.now(),
				schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
				accountId: w.account.accountId,
				messageId: own.messageId,
				sourceMailboxId: projects.mailboxId,
				destinationMailboxId: inbox.mailboxId,
				uid: other,
			},
			w.ctx(),
			1,
		);

		assert.deepEqual(w.imap.commands("MOVE"), []);
		assert.deepEqual(w.imap.uids("Projects"), [other]);
		assert.deepEqual(await w.row(own.messageId), before);
	});

	it("takes nothing from the other mail that has its number in the folder of the row", async () => {
		const lost = await lose();
		const { w, inbox, own, deliverOther } = lost;
		const other = deliverOther("INBOX");
		const shown = () =>
			Promise.all([
				w.row(own.messageId),
				w.client.envelope.getMessageData(own.messageId),
				w.client.threadMessage.getByMessageId(
					w.account.accountConfigId,
					own.messageId,
				),
			]);
		await handleMessageCopy(await copyOfTheReleaseBefore(lost), w.ctx(), 1);
		const before = await shown();
		assert.equal(before[0]?.uid, own.uid);
		assert.equal(before[0]?.abandonedMutation, MessageMutation.copy);

		await syncMessageBody(
			{
				type: "SYNC_MESSAGE_BODY",
				eventId: `evt-${own.messageId}`,
				timestamp: Date.now(),
				accountId: w.account.accountId,
				mailboxId: inbox.mailboxId,
				messageIds: [own.messageId],
				messages: [{ messageId: own.messageId, uid: own.uid }],
			},
			w.ctx(),
			1,
		);
		await w.sync(inbox.mailboxId);

		assert.deepEqual(w.imap.commands("COPY"), []);
		assert.deepEqual(w.imap.commands("BODY"), []);
		assert.deepEqual(w.imap.uids("INBOX"), [other]);
		assert.deepEqual(await shown(), before);
		const listed = await w.client.message.listAllByMailbox(inbox.mailboxId);
		assert.equal(
			listed.filter(
				({ messageId, uid }) => messageId !== own.messageId && uid === other,
			).length,
			1,
		);
	});

	it("settles in Junk when its mail is still there", async () => {
		const lost = await lose();
		const { w, inbox, junk, own, deliverOther } = lost;
		deliverOther("INBOX");

		assert.equal(await redrive(lost), 1);
		await w.sync(junk.mailboxId);
		await w.sync(junk.mailboxId);
		await w.sync(inbox.mailboxId);

		const row = await w.row(own.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.deepEqual(await w.threadRows(own.messageId), [
			{ mailboxId: junk.mailboxId, uid: own.uid, isDeleted: false },
		]);
		assert.equal(await redrive(lost), 0);
	});

	it("settles in the inbox when its mail had reached it", async () => {
		const lost = await lose();
		const { w, inbox, junk, own, deliverOther } = lost;
		deliverOther("INBOX");
		w.imap.expunge("Junk", own.uid);
		const reached = w.imap.deliver("INBOX", mail(own.messageIdHeader));
		await w.sync(inbox.mailboxId);

		assert.equal(await redrive(lost), 1);
		await w.sync(junk.mailboxId);
		await w.sync(inbox.mailboxId);

		const row = await w.row(own.messageId);
		assert.equal(row?.status, MessageStatus.active);
		assert.deepEqual(await w.threadRows(own.messageId), [
			{ mailboxId: inbox.mailboxId, uid: reached, isDeleted: false },
		]);
		assert.equal(await redrive(lost), 0);
	});
});
