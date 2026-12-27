import assert from "node:assert/strict";
import { after, before, describe, it, type TestContext } from "node:test";
import { handlers } from "@remit/backend/handlers";
import { type ApiConfig, serveApi } from "@remit/backend/serve";
import type { MailboxItem } from "@remit/data-ports";
import { MessagePlacementUnsettledError } from "@remit/data-ports/errors";
import { abandonedMutationOf } from "@remit/data-ports/message-settlement";
import { isAcceptedSchemaVersion } from "@remit/data-ports/mutation-events";
import {
	MailboxCursorState,
	MailboxSpecialUse,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	ExpungeRefusedError,
	REFUSED_SYNC_STATUS,
} from "@remit/mailbox-service";
import type {
	EmptyTrashEvent,
	MessageCopyEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
} from "../events.js";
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

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	trash: MailboxItem;
	trashed: SeededMessage[];
}

const arrange = async (count = 2): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const trash = await w.folder("Trash", {
		specialUse: MailboxSpecialUse.Trash,
	});
	const trashed: SeededMessage[] = [];
	for (let i = 0; i < count; i += 1) trashed.push(await w.message(trash));
	return { w, inbox, trash, trashed };
};

/** Empty Trash through the service the API calls, and hand back its event. */
const emptyTrash = async (a: Arranged): Promise<EmptyTrashEvent> => {
	await a.w.client.messageMove.emptyTrash(
		a.w.account.accountConfigId,
		a.w.account.accountId,
	);
	return emptyTrashEvent(a);
};

const emptyTrashEvent = (a: Arranged): EmptyTrashEvent => {
	const event = a.w
		.queued()
		.findLast(
			(body) => body.type === "EMPTY_TRASH",
		) as unknown as EmptyTrashEvent;
	assert.ok(event, "Empty Trash enqueued an EMPTY_TRASH");
	return event;
};

const run = (a: Arranged, event: EmptyTrashEvent) =>
	handleEmptyTrash(event, a.w.ctx());

const visible = async (a: Arranged): Promise<boolean[]> =>
	Promise.all(
		a.trashed.map(async (message) => {
			const row = await a.w.row(message.messageId);
			const listing = await a.w.threadRows(message.messageId);
			return (
				row?.status === MessageStatus.active &&
				listing.length > 0 &&
				listing.every((tm) => !tm.isDeleted)
			);
		}),
	);

const assertAllNotDeleted = async (a: Arranged): Promise<void> => {
	assert.deepEqual(await visible(a), [true, true]);
	for (const { messageId } of a.trashed) {
		const row = await a.w.row(messageId);
		assert.ok(row);
		assert.equal(abandonedMutationOf(row), MessageMutation.delete);
	}
	assert.ok(await a.w.undoneAt());
};

describe("Empty Trash", () => {
	it("expunges every message on the server and removes both local rows", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);

		await run(a, event);

		assert.deepEqual(a.w.imap.uids("Trash"), []);
		for (const message of a.trashed) {
			assert.equal(await a.w.row(message.messageId), undefined);
			assert.deepEqual(await a.w.threadRows(message.messageId), []);
		}
	});

	it("hands every row back when another client emptied the Trash first", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		a.w.imap.empty("Trash");

		await run(a, event);

		assert.deepEqual(await visible(a), [true, true]);
	});

	it("erases only mail that a row describes, and reads the folder again", async () => {
		const a = await arrange();
		const [own, other] = a.trashed;
		assert.ok(own && other);
		const newUid = a.w.imap.deliver("Trash", mail("<new@example.com>"));
		await a.w.client.message.renumberUids(a.trash.mailboxId, [
			{ messageId: other.messageId, uid: other.uid, newUid },
		]);

		await run(a, await emptyTrash(a));

		assert.deepEqual(a.w.imap.uids("Trash"), [other.uid, newUid]);
		assert.deepEqual(await visible(a), [false, true]);
		const kept = await a.w.row(other.messageId);
		assert.ok(kept);
		assert.equal(abandonedMutationOf(kept), MessageMutation.delete);
		await a.w.sync(a.trash.mailboxId);
		assert.equal((await a.w.row(other.messageId))?.uid, other.uid);

		await a.w.sync(a.trash.mailboxId);
		await run(a, await emptyTrash(a));
		assert.deepEqual(a.w.imap.uids("Trash"), []);
	});

	it("gives the rows back and tells the app when the job before it stopped halfway", async (t) => {
		const a = await arrange(1);
		const [other] = a.trashed;
		assert.ok(other);
		const newUid = a.w.imap.deliver("Trash", mail("<new@example.com>"));
		await a.w.client.message.renumberUids(a.trash.mailboxId, [
			{ messageId: other.messageId, uid: other.uid, newUid },
		]);
		const event = await emptyTrash(a);
		const { message } = a.w.client;
		const write = message.transitionPlacement;
		const stopped = t.mock.method(
			message,
			"transitionPlacement",
			async (...args: Parameters<typeof write>) => {
				if (args[2].status === MessageStatus.active) throw new Error("stopped");
				return write.apply(message, args);
			},
		);
		await assert.rejects(run(a, event), /stopped/);
		stopped.mock.restore();
		assert.deepEqual(await visible(a), [false]);

		await run(a, event);

		assert.deepEqual(await visible(a), [true]);
		assert.ok(await a.w.undoneAt());
		assert.deepEqual(a.w.imap.uids("Trash"), [other.uid, newUid]);
	});

	it("keeps the row of a message the expunge never reached", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		const [kept, gone] = a.trashed;
		a.w.imap.expunge("Trash", kept?.uid as number);

		await run(a, event);

		assert.equal(await a.w.row(gone?.messageId ?? ""), undefined);
		assert.equal(
			(await a.w.row(kept?.messageId ?? ""))?.status,
			MessageStatus.active,
		);
	});

	// A move into Trash that has not settled names Trash while still carrying
	// INBOX's uid. Matching it against the expunge would delete whatever Trash
	// holds at that number.
	it("leaves a message whose move into Trash has not settled", async () => {
		const a = await arrange(1);
		const moving = await a.w.message(a.inbox);
		await a.w.client.messageMove.deleteMessage(
			a.w.account.accountConfigId,
			moving.messageId,
			a.w.account.accountId,
		);
		const event = await emptyTrash(a);

		await run(a, event);

		const row = await a.w.row(moving.messageId);
		assert.equal(row?.status, MessageStatus.moving);
		assert.deepEqual(a.w.imap.uids("INBOX"), [moving.uid]);
		assert.equal(await a.w.row(a.trashed[0]?.messageId ?? ""), undefined);
	});

	// The first sync notices the new UIDVALIDITY, and the second renumbers the rows.
	for (const [when, syncs] of [
		["before a sync noticed", 0],
		["while it waits for its rebuild", 1],
		["after its rebuild", 2],
	] as const) {
		it(`says that nothing was deleted when the folder was made anew, ${when}`, async () => {
			const a = await arrange();
			const event = await emptyTrash(a);
			a.w.imap.setUidValidity("Trash", 99);
			for (let i = 0; i < syncs; i += 1) await a.w.sync(a.trash.mailboxId);

			await run(a, event);

			assert.deepEqual(a.w.imap.commands("EXPUNGE"), []);
			await assertAllNotDeleted(a);

			await a.w.sync(a.trash.mailboxId);
			await a.w.sync(a.trash.mailboxId);
			await assertAllNotDeleted(a);

			await run(a, await emptyTrash(a));
			assert.deepEqual(a.w.imap.uids("Trash"), []);
		});
	}

	it("expunges nothing when the Trash role becomes an ambiguous proposal", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		await a.w.client.mailboxSpecialUse.deleteByMailboxId(a.trash.mailboxId);
		await a.w.folder("INBOX/Prullenbak");

		await run(a, event);

		assert.equal(a.w.imap.connections, 0);
		await assertAllNotDeleted(a);
	});

	it("hands the rows back without connecting while the cursor is rebuilding", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		await a.w.client.mailbox.update(a.w.account.accountId, a.trash.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a, event);

		assert.equal(a.w.imap.connections, 0);
		await assertAllNotDeleted(a);
	});

	it("refuses an event minted under an unknown contract and hands the rows back", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);

		await run(a, { ...event, schemaVersion: 2 } as unknown as EmptyTrashEvent);

		assert.equal(a.w.imap.connections, 0);
		await assertAllNotDeleted(a);
	});

	it("acks without connecting when the Trash mailbox was deleted", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		await a.w.client.mailbox.delete(a.w.account.accountId, a.trash.mailboxId);

		await run(a, event);

		assert.equal(a.w.imap.connections, 0);
	});

	it("empties Trash under its current path when the folder was renamed after enqueue", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		a.w.imap.renameFolder("Trash", "Deleted Items");
		await a.w.client.mailbox.update(a.w.account.accountId, a.trash.mailboxId, {
			fullPath: "Deleted Items",
		});

		await run(a, event);

		assert.deepEqual(a.w.imap.uids("Deleted Items"), []);
	});

	it("rethrows a failed expunge so the event is retried", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		a.w.imap.failNext.EXPUNGE = new Error("Connection reset");

		await assert.rejects(run(a, event), /Connection reset/);

		assert.equal(a.w.imap.uids("Trash").length, 2);
	});

	it("hands the rows back as not deleted when a server without UIDPLUS would erase other mail too", async () => {
		const a = await arrange();
		const event = await emptyTrash(a);
		a.w.imap.uidplus = false;
		a.w.imap.deliver("Trash", mail("<marked@example.com>"), {
			flags: ["\\Deleted"],
		});

		await run(a, event);

		assert.equal(a.w.imap.uids("Trash").length, 3);
		assert.deepEqual(await visible(a), [true, true]);
		for (const { messageId } of a.trashed) {
			const row = await a.w.row(messageId);
			assert.equal(row?.syncStatus, REFUSED_SYNC_STATUS);
			assert.equal(row?.abandonedMutation, MessageMutation.delete);
		}
		assert.ok(await a.w.undoneAt());
	});

	describe("beside a copy out of Trash", () => {
		const copyOut = async (
			a: Arranged,
			message: SeededMessage,
		): Promise<MessageCopyEvent> => {
			await a.w.client.messageMove.copyMessage(
				a.w.account.accountConfigId,
				message.messageId,
				a.inbox.mailboxId,
				a.w.account.accountId,
			);
			return a.w.queued().at(-1) as unknown as MessageCopyEvent;
		};

		it("keeps the mail until its copy has arrived, and erases the others", async () => {
			const a = await arrange();
			const [copied, other] = a.trashed as [SeededMessage, SeededMessage];
			const copy = await copyOut(a, copied);
			const event = await emptyTrash(a);

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [copied.uid]);
			assert.equal(await a.w.row(other.messageId), undefined);
			assert.deepEqual(await visible(a), [true, false]);

			await handleMessageCopy(copy, a.w.ctx(), 1);
			assert.equal(a.w.imap.uids("INBOX", copied.messageIdHeader).length, 1);

			await run(a, await emptyTrash(a));
			assert.deepEqual(a.w.imap.uids("Trash"), []);
			assert.equal(await a.w.row(copied.messageId), undefined);
		});

		it("keeps a mail whose copy was given up after the press, until Trash is emptied again", async () => {
			const a = await arrange();
			const [copied] = a.trashed as [SeededMessage, SeededMessage];
			const copy = await copyOut(a, copied);
			const event = await emptyTrash(a);
			a.w.imap.uidplus = false;
			a.w.imap.ignoreNext.add("COPY");
			await handleMessageCopy(copy, a.w.ctx(), 1);
			a.w.imap.uidplus = true;

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [copied.uid]);
			assert.equal(
				(await a.w.row(copied.messageId))?.abandonedMutation,
				MessageMutation.copy,
			);

			await run(a, await emptyTrash(a));
			assert.deepEqual(a.w.imap.uids("Trash"), []);
		});

		it("keeps a mail that is copied after the sweep read which mail waits for one", async (t) => {
			const a = await arrange(0);
			const event = await emptyTrash(a);
			const late = await a.w.message(a.trash);
			const { message } = a.w.client;
			const read = message.listWaitingCopies.bind(message);
			let copy: MessageCopyEvent | undefined;
			t.mock.method(
				message,
				"listWaitingCopies",
				async (accountId: string) => {
					const copies = await read(accountId);
					copy = await copyOut(a, late);
					return copies;
				},
				{ times: 1 },
			);

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
			assert.ok(copy);
			await handleMessageCopy(copy, a.w.ctx(), 1);
			assert.equal(a.w.imap.uids("INBOX", late.messageIdHeader).length, 1);
		});

		it("keeps the copy of a request that came before the mark, when the same copy asked again is refused", async (t) => {
			const a = await arrange(0);
			const event = await emptyTrash(a);
			const late = await a.w.message(a.trash);
			const { message } = a.w.client;
			const store = message.copyMessage.bind(message);
			let copy: MessageCopyEvent | undefined;
			t.mock.method(
				message,
				"copyMessage",
				async (...args: Parameters<typeof store>) => {
					const stored = await store(...args);
					copy = await copyOut(a, late);
					await message.transitionPlacement(
						late.messageId,
						{ status: MessageStatus.active },
						{ status: MessageStatus.deleting },
					);
					return stored;
				},
				{ times: 1 },
			);

			await assert.rejects(copyOut(a, late), MessagePlacementUnsettledError);
			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
			assert.ok(copy);
			await handleMessageCopy(copy, a.w.ctx(), 1);
			assert.equal(a.w.imap.uids("INBOX", late.messageIdHeader).length, 1);
		});

		it("takes no copy of a mail that is being erased", async () => {
			const a = await arrange(1);
			const [first] = a.trashed as [SeededMessage];
			const event = await emptyTrash(a);

			await assert.rejects(copyOut(a, first), MessagePlacementUnsettledError);

			assert.deepEqual(
				await a.w.client.message.listAllByMailbox(a.inbox.mailboxId),
				[],
			);
			await run(a, event);
			assert.deepEqual(a.w.imap.uids("Trash"), []);
		});
	});

	describe("beside a move out of Trash", () => {
		const moveOut = async (
			a: Arranged,
			message: Pick<SeededMessage, "messageId">,
		): Promise<MessageMoveEvent> => {
			await a.w.client.messageMove.moveMessage(
				a.w.account.accountConfigId,
				message.messageId,
				a.inbox.mailboxId,
				a.w.account.accountId,
				a.trash.mailboxId,
			);
			return a.w.queued().at(-1) as unknown as MessageMoveEvent;
		};

		const giveUp = async (
			a: Arranged,
			move: MessageMoveEvent,
		): Promise<void> => {
			a.w.imap.failNext.MOVE = new Error("connection dropped");
			await handleMessageMove(move, a.w.ctx(), 3);
		};

		it("lets a mail arrive in its new folder when its move has not run yet", async () => {
			const a = await arrange();
			const [moved, other] = a.trashed as [SeededMessage, SeededMessage];
			const move = await moveOut(a, moved);
			const event = await emptyTrash(a);

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [moved.uid]);
			assert.equal(await a.w.row(other.messageId), undefined);
			await handleMessageMove(move, a.w.ctx(), 1);
			assert.equal(a.w.imap.uids("INBOX", moved.messageIdHeader).length, 1);
			const row = await a.w.row(moved.messageId);
			assert.equal(row?.status, MessageStatus.active);
			assert.equal(row?.mailboxId, a.inbox.mailboxId);
		});

		it("keeps a mail whose move gave up after the press, until Trash is emptied again", async () => {
			const a = await arrange();
			const [moved, other] = a.trashed as [SeededMessage, SeededMessage];
			const move = await moveOut(a, moved);
			const event = await emptyTrash(a);
			await giveUp(a, move);

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [moved.uid]);
			assert.equal(await a.w.row(other.messageId), undefined);
			assert.deepEqual(await visible(a), [true, false]);

			await a.w.client.messageMove.emptyTrash(
				a.w.account.accountConfigId,
				a.w.account.accountId,
			);
			await run(a, a.w.queued().at(-1) as unknown as EmptyTrashEvent);
			assert.deepEqual(a.w.imap.uids("Trash"), []);
		});

		/** Runs the sweep, with `meanwhile` right before or after it reads the rows. */
		const runWhile = async (
			t: TestContext,
			a: Arranged,
			event: EmptyTrashEvent,
			meanwhile: () => Promise<unknown>,
			when: "before" | "after" = "after",
		): Promise<void> => {
			const { message } = a.w.client;
			const read = message.listAllInOrLeaving.bind(message);
			t.mock.method(
				message,
				"listAllInOrLeaving",
				async (mailboxId: string) => {
					if (when === "before") await meanwhile();
					const rows = await read(mailboxId);
					if (when === "after") await meanwhile();
					return rows;
				},
				{ times: 1 },
			);
			await run(a, event);
		};

		it("spares a mail moved out after the rows were read", async (t) => {
			const a = await arrange(1);
			const event = await emptyTrash(a);
			const late = await a.w.message(a.trash);
			const later = await a.w.message(a.trash);

			await runWhile(t, a, event, () => moveOut(a, late));

			assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
			assert.equal(
				(await a.w.row(late.messageId))?.status,
				MessageStatus.moving,
			);
			assert.equal(await a.w.row(later.messageId), undefined);
		});

		it("spares a mail whose move began and gave up after the rows were read", async (t) => {
			const a = await arrange(1);
			const event = await emptyTrash(a);
			const late = await a.w.message(a.trash);

			await runWhile(t, a, event, async () => {
				await giveUp(a, await moveOut(a, late));
			});

			assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
			assert.equal(
				(await a.w.row(late.messageId))?.syncStatus,
				REFUSED_SYNC_STATUS,
			);
		});

		it("spares a mail that sync lists and the user moves out after the rows were read", async (t) => {
			const a = await arrange(1);
			const event = await emptyTrash(a);
			const uid = a.w.imap.deliver("Trash", mail("<unlisted@example.com>"));
			let move: MessageMoveEvent | undefined;

			await runWhile(t, a, event, async () => {
				await a.w.sync(a.trash.mailboxId);
				const [row] = await a.w.client.message.listByUids(a.trash.mailboxId, [
					uid,
				]);
				assert.ok(row, "sync listed the mail");
				move = await moveOut(a, row);
			});

			assert.deepEqual(a.w.imap.uids("Trash"), [uid]);
			assert.ok(move);
			await handleMessageMove(move, a.w.ctx(), 1);
			assert.equal(a.w.imap.uids("INBOX", "<unlisted@example.com>").length, 1);
		});

		it("gives no row back whose mail arrived and was emptied before the rows were read", async (t) => {
			const a = await arrange(1);
			const older = await emptyTrash(a);
			let late: SeededMessage | undefined;

			await runWhile(
				t,
				a,
				older,
				async () => {
					late = await a.w.message(a.trash);
					await emptyTrash(a);
				},
				"before",
			);

			assert.ok(late);
			assert.notEqual(
				(await a.w.row(late.messageId))?.status,
				MessageStatus.active,
			);
		});

		// An older split left some mails two rows at one uid.
		describe("when the mail has a second row in Trash", () => {
			const addTwin = async (
				a: Arranged,
				message: SeededMessage,
			): Promise<SeededMessage> => {
				const twin = await a.w.message(a.inbox);
				await a.w.client.message.updateUid(
					twin.messageId,
					message.uid,
					a.trash.mailboxId,
				);
				return twin;
			};

			it("spares it while one row is on its way out, and keeps the other marked", async () => {
				const a = await arrange();
				const [moved, other] = a.trashed as [SeededMessage, SeededMessage];
				const twin = await addTwin(a, moved);
				const move = await moveOut(a, twin);
				const event = await emptyTrash(a);

				await run(a, event);

				assert.deepEqual(a.w.imap.uids("Trash"), [moved.uid]);
				assert.equal(
					(await a.w.row(moved.messageId))?.status,
					MessageStatus.deleting,
				);
				assert.equal(await a.w.row(other.messageId), undefined);

				await giveUp(a, move);
				await run(a, await emptyTrash(a));
				assert.deepEqual(a.w.imap.uids("Trash"), []);
				assert.equal(await a.w.row(moved.messageId), undefined);
				assert.equal(await a.w.row(twin.messageId), undefined);
			});

			it("gives no row back that a later press marked", async (t) => {
				const a = await arrange(1);
				const [first] = a.trashed as [SeededMessage];
				const twin = await addTwin(a, first);
				const move = await moveOut(a, twin);
				const older = await emptyTrash(a);

				await runWhile(t, a, older, async () => {
					await giveUp(a, move);
					await emptyTrash(a);
				});

				assert.equal(
					(await a.w.row(first.messageId))?.status,
					MessageStatus.deleting,
				);
				await assert.rejects(moveOut(a, first), /was not moved/);
			});

			it("keeps the row it claimed marked when the other one was moved out meanwhile", async (t) => {
				const a = await arrange(0);
				const event = await emptyTrash(a);
				const late = await a.w.message(a.trash);
				const twin = await addTwin(a, late);

				await runWhile(t, a, event, () => moveOut(a, twin));

				assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
				assert.equal(
					(await a.w.row(late.messageId))?.status,
					MessageStatus.deleting,
				);
			});

			it("erases it when both rows are in Trash", async () => {
				const a = await arrange(1);
				const [first] = a.trashed as [SeededMessage];
				const twin = await addTwin(a, first);

				await run(a, await emptyTrash(a));

				assert.deepEqual(a.w.imap.uids("Trash"), []);
				assert.equal(await a.w.row(first.messageId), undefined);
				assert.equal(await a.w.row(twin.messageId), undefined);
			});
		});

		it("spares a mail on its way out that a rebuild left without a uid", async () => {
			const a = await arrange();
			const [moved, other] = a.trashed as [SeededMessage, SeededMessage];
			await moveOut(a, moved);
			const event = await emptyTrash(a);
			await a.w.client.message.renumberUids(a.trash.mailboxId, [
				{ messageId: moved.messageId, uid: moved.uid, newUid: 0 },
			]);

			await run(a, event);

			assert.deepEqual(a.w.imap.uids("Trash"), [moved.uid]);
			assert.equal(await a.w.row(other.messageId), undefined);
		});
	});

	describe("beside a permanent delete of one message", () => {
		const deleteOne = (a: Arranged, message: SeededMessage) =>
			a.w.client.messageMove.deleteMessage(
				a.w.account.accountConfigId,
				message.messageId,
				a.w.account.accountId,
				{ permanent: true },
			);
		const markOf = async (a: Arranged, message: SeededMessage) => ({
			status: (await a.w.row(message.messageId))?.status,
			hidden: (await a.w.threadRows(message.messageId)).map(
				(row) => row.isDeleted,
			),
		});
		const waiting = { status: MessageStatus.deleting, hidden: [true] };

		it("leaves the mark of a delete that came after it", async () => {
			const a = await arrange();
			const event = await emptyTrash(a);
			const later = await a.w.message(a.trash);
			await deleteOne(a, later);
			a.w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Trash");

			await run(a, event);

			assert.deepEqual(await visible(a), [true, true]);
			assert.deepEqual(await markOf(a, later), waiting);
			await handleMessageDelete(
				a.w.queued().at(-1) as unknown as MessageDeleteEvent,
				a.w.ctx(),
				1,
			);
			assert.equal(await a.w.row(later.messageId), undefined);
			assert.equal(a.w.imap.uids("Trash").length, 2);
		});

		it("does not take over the mark of a delete that came before it", async () => {
			const a = await arrange();
			const [first] = a.trashed as [SeededMessage, SeededMessage];
			await deleteOne(a, first);
			const event = await emptyTrash(a);
			a.w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Trash");

			await run(a, event);

			assert.deepEqual(await visible(a), [false, true]);
			assert.deepEqual(await markOf(a, first), waiting);
		});

		it("empties a message whose own delete was given up before", async () => {
			const a = await arrange(1);
			const [first] = a.trashed as [SeededMessage];
			await a.w.client.message.transitionPlacement(
				first.messageId,
				{},
				{
					syncStatus: MessageSyncStatus.abandoned,
					abandonedMutation: MessageMutation.delete,
				},
			);
			const event = await emptyTrash(a);
			a.w.imap.failNext.EXPUNGE = new ExpungeRefusedError("Trash");

			await run(a, event);

			assert.deepEqual(await visible(a), [true]);
		});
	});
});

describe("Empty Trash with the question first, as the app asks it", () => {
	const { handleFetch } = serveApi({ handlers, publicHandlers: {} });

	const request = async (
		a: Arranged,
		method: string,
		path: string,
	): Promise<{ status: number; body: Record<string, unknown> }> => {
		const { accountId, accountConfigId } = a.w.account;
		const response = await handleFetch(
			new Request(
				`https://mail.example.com/accounts/${accountId}/trash${path}`,
				{ method },
			),
			{
				config: {
					auth: { mode: "GatewayAuthorizer" },
					corsAllowedOrigins: [],
					responseValidation: "Skip",
				} as unknown as ApiConfig,
				client: async () => a.w.client,
				identity: async () => ({
					kind: "user",
					accountConfigId,
					sub: "user-1",
					email: "person@example.com",
				}),
				operator: async () => false,
				peopleDirectory: async () => null,
				connectedApps: async () => null,
			},
			"test",
		);
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	};

	const ask = async (a: Arranged) => {
		const { status, body } = await request(a, "GET", "");
		assert.equal(status, 200);
		return body as {
			messageCount: number;
			arrivingCount: number;
			confirmation: string;
		};
	};

	const agree = (a: Arranged, confirmation: string) =>
		request(
			a,
			"POST",
			`/empty?${new URLSearchParams({ confirmation }).toString()}`,
		);

	it("keeps mail that reaches Trash after the press, under a version that a worker of version 3 refuses", async () => {
		const a = await arrange();
		const arriving = await a.w.message(a.inbox);
		await a.w.client.messageMove.deleteMessage(
			a.w.account.accountConfigId,
			arriving.messageId,
			a.w.account.accountId,
		);
		const move = a.w.queued().at(-1);
		const { messageCount, arrivingCount, confirmation } = await ask(a);
		assert.deepEqual([messageCount, arrivingCount], [2, 1]);

		const pressed = await agree(a, confirmation);
		const event = emptyTrashEvent(a);
		const late = await a.w.message(a.trash);
		await handleMessageDelete(
			move as unknown as MessageDeleteEvent,
			a.w.ctx(),
			1,
		);
		await run(a, event);

		assert.deepEqual(pressed, { status: 200, body: { deletedCount: 2 } });
		assert.equal(isAcceptedSchemaVersion(event.schemaVersion), false);
		assert.equal(a.w.imap.uids("Trash").length, 2);
		for (const { messageIdHeader } of [late, arriving]) {
			assert.equal(a.w.imap.uids("Trash", messageIdHeader).length, 1);
		}
		assert.equal((await ask(a)).messageCount, 2);
	});

	it("erases nothing and says so when as many other messages are in Trash", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);
		const [restored] = a.trashed as [SeededMessage];
		await a.w.client.messageMove.moveMessage(
			a.w.account.accountConfigId,
			restored.messageId,
			a.inbox.mailboxId,
			a.w.account.accountId,
			a.trash.mailboxId,
		);
		await a.w.message(a.trash);
		const queuedBefore = a.w.queued().length;

		const { status, body } = await agree(a, confirmation);

		assert.deepEqual([status, body.code], [409, "trash_changed"]);
		assert.equal(a.w.queued().length, queuedBefore);
		const again = await ask(a);
		assert.equal(again.messageCount, 2);
		assert.notEqual(again.confirmation, confirmation);
	});

	it("takes the same answer twice while the mail server still erases", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);

		const first = await agree(a, confirmation);
		const second = await agree(a, confirmation);

		const erasing = { status: 200, body: { deletedCount: 2 } };
		assert.deepEqual([first, second], [erasing, erasing]);
	});

	it("counts only the mail that came after an erase, and keeps it when the lost answer comes again", async () => {
		const a = await arrange();
		const { confirmation } = await ask(a);
		await agree(a, confirmation);
		const late = await a.w.message(a.trash);

		const { messageCount, confirmation: forLate } = await ask(a);
		const again = await agree(a, confirmation);
		const event = emptyTrashEvent(a);

		assert.equal(messageCount, 1);
		assert.deepEqual(again, { status: 200, body: { deletedCount: 2 } });
		assert.equal((await ask(a)).confirmation, forLate);
		await run(a, event);
		await run(a, event);
		assert.deepEqual(a.w.imap.uids("Trash"), [late.uid]);
		assert.deepEqual((await agree(a, confirmation)).status, 409);
		assert.equal((await a.w.row(late.messageId))?.status, "active");

		await agree(a, forLate);
		await run(a, emptyTrashEvent(a));
		assert.deepEqual(a.w.imap.uids("Trash"), []);
	});

	it("finishes a press that was cut off halfway when the same answer comes again", async (t) => {
		const a = await arrange();
		const { confirmation } = await ask(a);
		const { message } = a.w.client;
		const mark = message.transitionPlacement.bind(message);
		let marks = 0;
		const stopped = t.mock.method(
			message,
			"transitionPlacement",
			async (...args: Parameters<typeof mark>) => {
				marks += 1;
				if (marks > 1) throw new Error("the process stopped");
				return mark(...args);
			},
		);
		assert.equal((await agree(a, confirmation)).status, 500);
		stopped.mock.restore();
		assert.equal((await ask(a)).messageCount, 1);

		const again = await agree(a, confirmation);
		await run(a, emptyTrashEvent(a));

		assert.deepEqual(again, { status: 200, body: { deletedCount: 2 } });
		assert.deepEqual(a.w.imap.uids("Trash"), []);
	});

	it("asks again when the question was about no mail and some came since", async () => {
		const a = await arrange(0);
		const { messageCount, confirmation } = await ask(a);
		await a.w.message(a.trash);

		assert.equal(messageCount, 0);
		assert.equal((await agree(a, confirmation)).status, 409);
	});
});
