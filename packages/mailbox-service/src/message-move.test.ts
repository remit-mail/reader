import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	AccountItem,
	CreateMessageInput,
	MailboxItem,
	MessageItem,
} from "@remit/data-ports";
import { MessagePlacementUnsettledError } from "@remit/data-ports/errors";
import { composeFolderRoleAppointmentName } from "@remit/data-ports/folder-role";
import { deriveAddressId, deriveCopyMessageId } from "@remit/data-ports/id";
import {
	CanonicalMailboxRole,
	MessageClassificationState,
	SenderOverride,
	SenderTrust,
} from "@remit/domain-enums";
import { BodySyncService } from "./body-sync.js";
import { contentHashOf } from "./content-hash.js";
import { decidePlacement } from "./heuristics/classifyPlacement.js";
import {
	MessageMoveService,
	NoTrashMailboxError,
	StaleTrashAppointmentError,
	UnconfirmedTrashMailboxError,
} from "./message-move.js";
import { restoreSourcePlacement } from "./restore-source-placement.js";
import { SyncWarningService } from "./sync-warning.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	beforeNext,
	openStore,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
	silentLog,
	spamConfigFor,
	syncFolder,
} from "./test-helpers/test-store.js";

type TrashSetup = "flagged" | "proposed" | "none" | "appointed" | "stale";

let store: Store;
let capture: RecordingQueue;
let queue: RecordedMessage[];
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let archive: MailboxItem;
let junk: MailboxItem;
let trash: MailboxItem | undefined;

beforeEach(async () => {
	capture = recordingQueue();
	queue = capture.sent;
	store = await openStore();
	imap = new FakeImapServer();
});

afterEach(async () => {
	await store.close();
});

const appoint = (mailboxId: string) =>
	store.accountSetting.upsert({
		accountConfigId: account.accountConfigId,
		name: composeFolderRoleAppointmentName(
			account.accountId,
			CanonicalMailboxRole.Trash,
		),
		value: { kind: "String", value: mailboxId },
	});

const world = async (setup: TrashSetup = "flagged") => {
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	archive = await seedMailbox(store, account, "Archive");
	junk = await seedMailbox(store, account, "Junk", { specialUse: "Junk" });
	trash = undefined;
	if (setup === "flagged" || setup === "stale") {
		trash = await seedMailbox(store, account, "INBOX/Trash", {
			specialUse: "Trash",
		});
	}
	if (setup === "proposed") {
		trash = await seedMailbox(store, account, "Trash");
		await seedMailbox(store, account, "INBOX/Prullenbak");
	}
	if (setup === "appointed") {
		await seedMailbox(store, account, "Deleted");
		trash = await seedMailbox(store, account, "Bin");
		await appoint(trash.mailboxId);
	}
	if (setup === "stale") {
		await appoint("mbx-appointed-and-gone");
	}
	for (const mailbox of await store.mailbox.listAllByAccount(
		account.accountId,
	)) {
		imap.addFolder(mailbox.fullPath);
	}
};

const service = () =>
	new MessageMoveService({
		messageService: store.message,
		mailboxService: store.mailbox,
		mailboxSpecialUseService: store.mailboxSpecialUse,
		threadMessageService: store.threadMessage,
		addressService: store.address,
		queue: capture.fifo,
		moveSettleTimeoutMs: 200,
		moveSettlePollMs: 10,
	});

const rowIn = async (
	mailbox: MailboxItem,
	uid: number,
	message: Partial<CreateMessageInput> = {},
) =>
	(await seedMessage(store, account, mailbox, uid, { message })).message
		.messageId;

const midMove = async (uid = 42) => {
	const messageId = await rowIn(inbox, uid);
	await service().moveMessage(
		account.accountConfigId,
		messageId,
		archive.mailboxId,
		account.accountId,
		inbox.mailboxId,
	);
	queue.length = 0;
	return messageId;
};

const midDelete = async (uid = 42) => {
	const messageId = await rowIn(inbox, uid);
	await service().deleteMessages(
		account.accountConfigId,
		[messageId],
		account.accountId,
	);
	queue.length = 0;
	return messageId;
};

const settleLater = (messageId: string, uid = 907) =>
	setTimeout(() => {
		void store.message.updateUid(messageId, uid, archive.mailboxId);
	}, 30);

const row = (messageId: string) => store.message.get(messageId);

const listing = (messageId: string) =>
	store.threadMessage.findByMessageId(account.accountConfigId, messageId);

/** Through the connection the repositories use: the store hands out no other. */
const dropSearchTable = () => {
	const { db } = store.message as unknown as {
		db: { run: (statement: string) => void };
	};
	db.run("DROP TABLE thread_message_fts");
};

const fail = async (): Promise<never> => {
	throw new Error("SQLITE_BUSY");
};

describe("a move or delete that fails halfway", () => {
	const change = (action: "move" | "trash" | "erase", messageId: string) =>
		action === "move"
			? service().moveMessages(
					account.accountConfigId,
					[messageId],
					archive.mailboxId,
					account.accountId,
				)
			: service().deleteMessages(
					account.accountConfigId,
					[messageId],
					account.accountId,
					{ permanent: action === "erase" },
				);

	for (const action of ["move", "trash", "erase"] as const) {
		it(`puts the mail back when a local write of the ${action} fails`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5, { movedByRemit: true });
			beforeNext(store.threadMessage, "update", fail);

			await assert.rejects(change(action, messageId), /SQLITE_BUSY/);

			const { status, mailboxId, uid, movedByRemit } = await row(messageId);
			assert.deepEqual(
				{ status, mailboxId, uid, movedByRemit },
				{
					status: "active",
					mailboxId: inbox.mailboxId,
					uid: 5,
					movedByRemit: true,
				},
			);
			assert.equal((await listing(messageId))?.mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 0);
		});

		it(`names the mail that a failed ${action} could not put back`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			capture.answer(async () => {
				beforeNext(store.message, "transitionPlacement", fail);
				throw new Error("queue down");
			});

			const outcome = await change(action, messageId);

			assert.deepEqual(outcome.delayedMessageIds, [messageId]);
			assert.notEqual((await row(messageId)).status, "active");
			const named = "moved" in outcome ? outcome.moved : outcome.trashed;
			assert.equal(named.length, action === "erase" ? 0 : 1);
			assert.ok(
				!("refusedMessageIds" in outcome) ||
					outcome.refusedMessageIds.length === 0,
			);
		});
	}

	for (const [name, action, failAfterTheOther] of [
		[
			"the lookup before its move to Trash",
			"trash",
			(other: () => Promise<never>) =>
				beforeNext(store.threadMessage, "findByMessageId", other),
		],
		[
			"the mark of its move",
			"move",
			(other: () => Promise<never>) =>
				beforeNext(store.message, "transitionPlacement", other),
		],
		[
			"the mark of its erase",
			"erase",
			(other: () => Promise<never>) =>
				beforeNext(store.message, "transitionPlacement", other),
		],
	] as const) {
		it(`leaves the mark of another request alone when ${name} fails`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			let marked: MessageItem | undefined;
			failAfterTheOther(async () => {
				await change(action, messageId);
				marked = await row(messageId);
				return fail();
			});

			await assert.rejects(change(action, messageId), /SQLITE_BUSY/);

			assert.equal(marked?.status, action === "erase" ? "deleting" : "moving");
			assert.deepEqual(await row(messageId), marked);
			assert.deepEqual(
				queue.map((event) => event.body.messageId),
				[messageId],
			);
		});
	}

	for (const action of ["move", "trash"] as const) {
		it(`answers a ${action} with an error, not as delayed, when only the search index is broken`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			dropSearchTable();

			await assert.rejects(change(action, messageId), (error: Error) =>
				/no such table: thread_message_fts/.test(String(error.cause)),
			);

			const { status, mailboxId, uid } = await row(messageId);
			assert.deepEqual(
				{ status, mailboxId, uid },
				{ status: "active", mailboxId: inbox.mailboxId, uid: 5 },
			);
			assert.equal((await listing(messageId))?.mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 0);
		});
	}

	/** Runs `action` once the undo is written, before the service goes on. */
	const afterUndo = (action: () => Promise<unknown>) => {
		const undo = store.message.transitionPlacement;
		store.message.transitionPlacement = async (...args) => {
			store.message.transitionPlacement = undo;
			const undone = await undo.apply(store.message, args);
			await action();
			return undone;
		};
	};
	const rowCannotBeRead = async () => beforeNext(store.message, "get", fail);

	for (const [name, next] of [
		["the row can't be read after the undo", rowCannotBeRead],
		[
			"Empty Trash marks the mail after the undo",
			async () => {
				capture.answer(async () => ({}));
				await service().emptyTrash(account.accountConfigId, account.accountId);
			},
		],
		[
			"the undo reports an error and the row can't be read",
			async () => {
				await rowCannotBeRead();
				await fail();
			},
		],
	] as const) {
		it(`answers a move out of Trash with an error when ${name}`, async () => {
			await world();
			const messageId = await rowIn(trash as MailboxItem, 5);
			capture.answer(async () => {
				afterUndo(next);
				throw new Error("queue down");
			});

			await assert.rejects(change("move", messageId), /queue down/);

			assert.equal((await listing(messageId))?.mailboxId, trash?.mailboxId);
		});
	}

	it("sends the deletes that were marked before one failed", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		beforeNext(store.threadMessage, "update", fail);

		const { refusedMessageIds, trashed } = await service().deleteMessages(
			account.accountConfigId,
			messageIds,
			account.accountId,
		);

		const [left] = refusedMessageIds;
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
		const gone = messageIds.filter((id) => id !== left);
		assert.deepEqual(
			trashed.map(({ messageId }) => messageId),
			gone,
		);
		assert.deepEqual(
			queue.map((event) => event.body.messageId),
			gone,
		);
	});

	for (const action of ["move", "trash"] as const) {
		it(`does not need a conversation to ${action} a mail`, async () => {
			await world();
			const messageId = await rowIn(inbox, 5);
			await store.threadMessage.delete(
				account.accountConfigId,
				(await listing(messageId))?.threadMessageId as string,
			);

			await change(action, messageId);

			assert.notEqual((await row(messageId)).mailboxId, inbox.mailboxId);
			assert.equal(queue.length, 1);
		});
	}
});

describe("moving a message", () => {
	it("moves locally first and enqueues the IMAP move from the folder it is in", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);

		await service().moveMessages(
			account.accountConfigId,
			[messageId],
			archive.mailboxId,
			account.accountId,
		);

		const moved = await row(messageId);
		assert.equal(moved.mailboxId, archive.mailboxId);
		assert.equal(moved.syncStatus, "pending");
		assert.deepEqual(
			queue.map((event) => [
				event.body.type,
				event.body.schemaVersion,
				event.body.sourceMailboxId,
				event.body.uid,
			]),
			[["MESSAGE_MOVE", 3, inbox.mailboxId, 337]],
		);
	});

	it("does nothing for a move into the folder the message is already in", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);
		const before = await row(messageId);

		await service().moveMessages(
			account.accountConfigId,
			[messageId],
			inbox.mailboxId,
			account.accountId,
		);

		assert.equal(queue.length, 0);
		assert.deepEqual(await row(messageId), before);
	});

	it("does not report a message that is gone as moved", async () => {
		await world();
		const messageId = await rowIn(inbox, 337);

		const { moved } = await service().moveMessages(
			account.accountConfigId,
			[messageId, "msg-gone"],
			archive.mailboxId,
			account.accountId,
		);

		assert.deepEqual(
			moved.map((message) => [message.messageId, message.mailboxId]),
			[[messageId, inbox.mailboxId]],
		);
	});

	it("moves the others while one is being erased", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		const [read] = await store.message.get(messageIds);
		const other = messageIds.find((id) => id !== read.messageId) as string;
		await service().deleteMessages(
			account.accountConfigId,
			[read.messageId],
			account.accountId,
			{ permanent: true },
		);
		const erasing = await row(read.messageId);
		const move = (ids: string[]) =>
			service().moveMessages(
				account.accountConfigId,
				ids,
				archive.mailboxId,
				account.accountId,
			);

		const { moved } = await move(messageIds);

		assert.deepEqual(
			moved.map(({ messageId }) => messageId),
			[other],
		);
		assert.deepEqual(await row(read.messageId), erasing);
		assert.deepEqual((await move([read.messageId])).moved, []);
	});

	for (const action of ["move", "delete"] as const) {
		it(`${action}s the others when one goes while this waits for it`, async () => {
			await world();
			const other = await rowIn(inbox, 1);
			const going = await midMove();
			setTimeout(() => void store.message.delete(going, "MayReturn"), 30);
			const ids = [going, other];

			const outcome =
				action === "move"
					? await service().moveMessages(
							account.accountConfigId,
							ids,
							archive.mailboxId,
							account.accountId,
						)
					: await service().deleteMessages(
							account.accountConfigId,
							ids,
							account.accountId,
						);

			if ("refusedMessageIds" in outcome) {
				assert.deepEqual(outcome.refusedMessageIds, [going]);
			}
			const named = "moved" in outcome ? outcome.moved : outcome.trashed;
			assert.deepEqual(
				named.map(({ messageId }) => messageId),
				[other],
			);
		});
	}

	it("names a failure only when a message stayed behind", async () => {
		await world();
		const [last, ...two] = [
			await rowIn(inbox, 1),
			await rowIn(inbox, 2),
			await rowIn(inbox, 3),
		];
		capture.answer(async () => {
			beforeNext(store.message, "transitionPlacement", fail);
			throw new Error("queue down");
		});
		const move = (messageIds: string[]) =>
			service().moveMessages(
				account.accountConfigId,
				messageIds,
				archive.mailboxId,
				account.accountId,
			);

		const nothingLeft = await move([last]);
		const oneLeft = await move(two);

		assert.deepEqual(nothingLeft.delayedMessageIds, [last]);
		assert.equal(nothingLeft.fault, undefined);
		assert.equal(oneLeft.moved.length, 1);
		assert.match(String(oneLeft.fault), /was not undone/);
	});

	it("still names the moves the queue took when it refuses a later one", async () => {
		await world();
		const messageIds = [await rowIn(inbox, 1), await rowIn(inbox, 2)];
		capture.answer(async () => {
			if (queue.length > 1) throw new Error("queue down");
		});
		const move = () =>
			service().moveMessages(
				account.accountConfigId,
				messageIds,
				archive.mailboxId,
				account.accountId,
			);

		const { moved } = await move();

		const [accepted] = queue.map((event) => event.body.messageId);
		assert.deepEqual(
			moved.map((message) => [message.messageId, message.mailboxId]),
			[[accepted, inbox.mailboxId]],
		);
		const left = messageIds.find((id) => id !== accepted) as string;
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
	});

	it("binds the confirmed folder and uid once an in-flight move settles", async () => {
		await world();
		const messageId = await midMove();

		settleLater(messageId);
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			inbox.mailboxId,
			account.accountId,
			archive.mailboxId,
		);

		assert.deepEqual(
			queue.map((event) => [event.body.sourceMailboxId, event.body.uid]),
			[[archive.mailboxId, 907]],
		);
	});

	it("refuses and writes nothing while the earlier move never settles", async () => {
		await world();
		const messageId = await midMove();
		const before = await row(messageId);

		await assert.rejects(
			service().moveMessage(
				account.accountConfigId,
				messageId,
				inbox.mailboxId,
				account.accountId,
				archive.mailboxId,
			),
			(error: unknown) =>
				error instanceof MessagePlacementUnsettledError &&
				error.statusCode === 409 &&
				error.publicApiError?.details?.reason === "in_flight",
		);

		assert.equal(queue.length, 0);
		assert.deepEqual(await row(messageId), before);
	});

	it("never answers the same-folder skip from a folder the message has not reached", async () => {
		await world();
		const messageId = await midMove();

		await assert.rejects(
			service().moveMessage(
				account.accountConfigId,
				messageId,
				archive.mailboxId,
				account.accountId,
				archive.mailboxId,
			),
			MessagePlacementUnsettledError,
		);
		assert.equal(queue.length, 0);
	});

	it("moves no part of a batch while one row is in flight", async () => {
		await world();
		const settled = await rowIn(inbox, 11);
		const moving = await midMove();

		await assert.rejects(
			service().moveMessages(
				account.accountConfigId,
				[settled, moving],
				archive.mailboxId,
				account.accountId,
			),
			MessagePlacementUnsettledError,
		);

		assert.equal(queue.length, 0);
		assert.equal((await row(settled)).mailboxId, inbox.mailboxId);
	});

	it("waits out a delete into Trash in flight rather than binding its borrowed uid", async () => {
		await world();
		const messageId = await midDelete();
		assert.equal((await row(messageId)).mailboxId, trash?.mailboxId);

		await assert.rejects(
			service().moveMessage(
				account.accountConfigId,
				messageId,
				inbox.mailboxId,
				account.accountId,
				trash?.mailboxId as string,
			),
			MessagePlacementUnsettledError,
		);
		assert.equal(queue.length, 0);
	});

	it("moves a row a move gave up on without waiting", async () => {
		await world();
		const stranded = await midMove();
		await restoreSourcePlacement(
			{ messageService: store.message },
			{
				messageId: stranded,
				sourceMailboxId: inbox.mailboxId,
				uid: 42,
				syncStatus: "abandoned",
				abandonedMutation: "move",
			},
		);
		assert.equal((await row(stranded)).syncStatus, "abandoned");

		const startedAt = Date.now();
		await service().moveMessage(
			account.accountConfigId,
			stranded,
			archive.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);

		assert.ok(Date.now() - startedAt < 150);
		assert.equal((await row(stranded)).mailboxId, archive.mailboxId);
	});

	for (const action of ["move", "delete", "copy"] as const) {
		it(`refuses to ${action} a copy the server never confirms, writing nothing`, async () => {
			await world();
			const original = await rowIn(inbox, 5);
			await service().copyMessage(
				account.accountConfigId,
				original,
				archive.mailboxId,
				account.accountId,
			);
			queue.length = 0;
			const copy = deriveCopyMessageId(original, archive.mailboxId);
			const before = await row(copy);

			await assert.rejects(
				action === "delete"
					? service().deleteMessages(
							account.accountConfigId,
							[copy],
							account.accountId,
							{ permanent: true },
						)
					: service()[`${action}Message`](
							account.accountConfigId,
							copy,
							inbox.mailboxId,
							account.accountId,
							archive.mailboxId,
						),
				(error: unknown) =>
					error instanceof MessagePlacementUnsettledError &&
					error.statusCode === 409 &&
					error.publicApiError?.details?.reason === "in_flight",
			);

			assert.equal(queue.length, 0);
			assert.deepEqual(await row(copy), before);
		});
	}
});

describe("deleting a message", () => {
	const remove = (messageIds: string[], permanent = false) =>
		service().deleteMessages(
			account.accountConfigId,
			messageIds,
			account.accountId,
			permanent ? { permanent } : undefined,
		);

	it("moves it into a Trash the server flagged under a nested path", async () => {
		await world("flagged");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId]);

		assert.equal((await row(messageId)).mailboxId, trash?.mailboxId);
		assert.deepEqual(
			queue.map((event) => [
				event.body.operation,
				event.body.destinationMailboxId,
			]),
			[["move_to_trash", trash?.mailboxId]],
		);
	});

	it("files into a Trash that resolves by name alone", async () => {
		await world("proposed");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId]);

		assert.equal((await row(messageId)).mailboxId, trash?.mailboxId);
	});

	for (const [setup, error, reason] of [
		["none", NoTrashMailboxError, "none"],
		["stale", StaleTrashAppointmentError, "stale"],
	] as const) {
		it(`refuses and touches nothing when the Trash is ${reason}`, async () => {
			await world(setup);
			const messageId = await rowIn(inbox, 5);
			const before = await row(messageId);

			await assert.rejects(
				remove([messageId]),
				(thrown: unknown) =>
					thrown instanceof error &&
					thrown.statusCode === 409 &&
					thrown.publicApiError?.details?.reason === reason,
			);

			assert.equal(queue.length, 0);
			assert.deepEqual(await row(messageId), before);
		});
	}

	it("expunges only when asked for a permanent delete", async () => {
		await world("none");
		const messageId = await rowIn(inbox, 5);

		await remove([messageId], true);

		assert.deepEqual(
			queue.map((event) => event.body.operation),
			["permanent_delete"],
		);
	});

	it("moves the rest of a batch and leaves the message already in Trash", async () => {
		await world("flagged");
		const listed = await rowIn(inbox, 5);
		const trashed = await rowIn(trash as MailboxItem, 5);
		const before = await row(trashed);

		const { refusedMessageIds } = await remove([listed, trashed]);

		assert.deepEqual(refusedMessageIds, [trashed]);
		assert.deepEqual(await row(trashed), before);
		assert.deepEqual(
			queue.map((event) => [event.body.operation, event.body.messageId]),
			[["move_to_trash", listed]],
		);
	});

	it("still names the deletes the queue took when it refuses a later batch", async () => {
		await world("flagged");
		const messageIds: string[] = [];
		for (let uid = 1; uid <= 11; uid += 1) {
			messageIds.push(await rowIn(inbox, uid));
		}
		capture.answer(async () => {
			if (queue.length > 10) throw new Error("queue down");
		});

		const { refusedMessageIds, trashed } = await remove(messageIds);

		const [left] = refusedMessageIds;
		assert.equal(refusedMessageIds.length, 1);
		assert.equal((await row(left)).mailboxId, inbox.mailboxId);
		assert.deepEqual(
			trashed.map((message) => [message.messageId, message.mailboxId]).sort(),
			messageIds
				.filter((id) => id !== left)
				.map((id) => [id, inbox.mailboxId])
				.sort(),
		);
	});

	it("withholds a sender whose only other mail is in Junk once this one is in Trash", async () => {
		await world("flagged");
		const raw = eml({ From: "Spam <spam@example.com>" });
		await arriveAt(store, imap, account, junk, raw);
		const kept = await arriveAt(
			store,
			imap,
			account,
			inbox,
			eml({ From: "Spam <spam@example.com>", "Message-ID": "<b@x>" }),
		);
		const sender = () =>
			store.address.getAddress(
				account.accountConfigId,
				deriveAddressId(account.accountConfigId, "spam@example.com"),
			);
		assert.equal((await sender()).flags.junkOnly, undefined);

		await remove([kept]);

		assert.equal((await sender()).flags.junkOnly?.value, true);
	});

	it("binds the confirmed pair once an in-flight move settles", async () => {
		await world("flagged");
		const messageId = await midMove();

		settleLater(messageId);
		await remove([messageId]);

		assert.deepEqual(
			queue.map((event) => [event.body.mailboxId, event.body.uid]),
			[[archive.mailboxId, 907]],
		);
	});

	it("expunges no part of a batch while one row is in flight, and all of it once it settles", async () => {
		await world("flagged");
		const settled = await rowIn(inbox, 11);
		const moving = await midMove();

		await assert.rejects(
			remove([settled, moving], true),
			MessagePlacementUnsettledError,
		);
		assert.equal(queue.length, 0);

		settleLater(moving);
		await remove([settled, moving], true);

		assert.deepEqual(
			queue.map((event) => [event.body.messageId, event.body.uid]).sort(),
			[
				[moving, 907],
				[settled, 11],
			].sort(),
		);
	});
});

describe("copying a message", () => {
	const copy = (messageIds: string[], destination: MailboxItem) =>
		service().copyMessages(
			account.accountConfigId,
			messageIds,
			destination.mailboxId,
			account.accountId,
		);

	const COPIED = eml({
		"Message-ID": "<copied@example.com>",
		"List-Id": "LinkedIn Invitations <invitations.linkedin.com>",
	});

	const source = async () => {
		const messageId = await arriveAt(store, imap, account, inbox, COPIED);
		await new BodySyncService(
			store.message,
			store.storage(),
			store.threadMessage,
			store.address,
			store.mailboxSpecialUse,
			store.envelope,
			new SyncWarningService(store.syncWarning),
			spamConfigFor(store),
			Number.POSITIVE_INFINITY,
			silentLog,
		).syncBodies(
			[messageId],
			account.accountId,
			account.accountConfigId,
			{
				mailboxId: inbox.mailboxId,
				fullPath: inbox.fullPath,
				placement: "inbox",
				uidValidity: inbox.uidValidity,
				createdAt: inbox.createdAt,
			},
			async () => imap.connection(),
			{
				force: false,
				concurrency: 1,
				bytesInFlight: 1024 * 1024,
				isLastAttempt: true,
			},
		);
		return messageId;
	};

	const threads = async (messageId: string) =>
		store.threadMessage.findAllByMessageId(account.accountConfigId, messageId);

	it("derives the copy's id from source and destination and carries its derived fields", async () => {
		await world();
		const original = await source();

		await copy([original], archive);

		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		const copied = await row(copyId);
		assert.equal(copied.mailboxId, archive.mailboxId);
		assert.equal(
			copied.classificationState,
			MessageClassificationState.Examined,
		);
		assert.equal(copied.contentHash, contentHashOf(COPIED));
		assert.equal((await threads(copyId))[0].listId, "invitations.linkedin.com");
		assert.deepEqual(
			queue.map((event) => event.body.type),
			["MESSAGE_COPY"],
		);
	});

	it("converges a replayed copy on one row", async () => {
		await world();
		const original = await source();

		await copy([original], archive);
		await copy([original], archive);

		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		assert.equal((await threads(copyId)).length, 1);
		assert.equal(
			(await store.message.listAllByMailbox(archive.mailboxId)).length,
			1,
		);
	});

	it("takes the copy back when the queue refuses it, and leaves nothing in the list", async () => {
		await world();
		const original = await source();
		capture.answer(async () => {
			throw new Error("queue down");
		});

		await assert.rejects(copy([original], archive), /queue down/);

		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		assert.deepEqual(
			await store.message.listAllByMailbox(archive.mailboxId),
			[],
		);
		assert.deepEqual(await threads(copyId), []);
	});

	it("keeps the copy that a second request asked for when the queue refuses the first", async () => {
		await world();
		const original = await source();
		let isFirst = true;
		capture.answer(async () => {
			if (!isFirst) return;
			isFirst = false;
			await copy([original], archive);
			throw new Error("queue down");
		});

		await assert.rejects(copy([original], archive), /queue down/);

		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		assert.equal((await row(copyId)).status, "moving");
		assert.equal((await threads(copyId)).length, 1);
	});

	it("adds no third row when the destination folder syncs the copy", async () => {
		await world();
		const original = await source();
		await copy([original], archive);
		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		const uid = imap.deliver("Archive", COPIED);
		await store.message.updateUid(copyId, uid, archive.mailboxId);

		await syncFolder(store, account, archive, imap);

		assert.equal(
			(await store.message.listAllByMailbox(archive.mailboxId)).length,
			1,
		);
		assert.equal((await row(original)).mailboxId, inbox.mailboxId);
		assert.equal((await threads(copyId)).length, 1);
	});

	it("deletes the copy or the original without touching the other", async () => {
		await world();
		const original = await source();
		await copy([original], archive);
		const copyId = deriveCopyMessageId(original, archive.mailboxId);
		await store.message.updateUid(copyId, 77, archive.mailboxId);

		await service().deleteMessages(
			account.accountConfigId,
			[copyId],
			account.accountId,
			{ permanent: true },
		);

		const hidden = async (messageId: string) =>
			(await threads(messageId)).map((row) => row.isDeleted);
		assert.deepEqual(await hidden(copyId), [true]);
		assert.deepEqual(await hidden(original), [false]);
	});

	it("binds the confirmed pair once an in-flight move settles, and refuses a batch until then", async () => {
		await world();
		const settled = await rowIn(inbox, 11);
		const moving = await midMove();

		await assert.rejects(
			copy([settled, moving], junk),
			MessagePlacementUnsettledError,
		);
		assert.equal(queue.length, 0);

		settleLater(moving);
		await service().copyMessage(
			account.accountConfigId,
			moving,
			inbox.mailboxId,
			account.accountId,
		);

		assert.deepEqual(
			queue.map((event) => [event.body.sourceMailboxId, event.body.uid]),
			[[archive.mailboxId, 907]],
		);
	});
});

describe("copying a batch with a message that is being erased", () => {
	it("copies none of it", async () => {
		await world();
		const stays = await rowIn(inbox, 11);
		const erased = await rowIn(inbox, 12);
		await service().deleteMessages(
			account.accountConfigId,
			[erased],
			account.accountId,
			{ permanent: true },
		);

		await assert.rejects(
			service().copyMessages(
				account.accountConfigId,
				[stays, erased],
				archive.mailboxId,
				account.accountId,
			),
			MessagePlacementUnsettledError,
		);

		assert.deepEqual(
			await store.message.listAllByMailbox(archive.mailboxId),
			[],
		);
		assert.deepEqual(
			queue.map((event) => event.body.type),
			["MESSAGE_DELETE"],
		);
	});
});

describe("a copied message's body", () => {
	it("stays findable by a word in it in the destination", async () => {
		await world();
		const original = await rowIn(inbox, 5);
		await store.message.setSearchText(original, "the zygomorphic flower");

		await service().copyMessage(
			account.accountConfigId,
			original,
			archive.mailboxId,
			account.accountId,
		);

		const found = await store.threadMessage.searchByDate(
			account.accountConfigId,
			{ query: "zygomorphic" },
			{ mailboxIds: new Set([archive.mailboxId]) },
		);
		assert.deepEqual(
			found.items.map((item) => item.messageId),
			[deriveCopyMessageId(original, archive.mailboxId)],
		);
	});
});

describe("emptying the Trash", () => {
	const empty = () =>
		service().emptyTrash(account.accountConfigId, account.accountId);

	it("empties the appointed Trash, never the folder called Deleted", async () => {
		await world("appointed");
		const binned = await rowIn(trash as MailboxItem, 1);

		const { deletedCount } = await empty();

		assert.equal(deletedCount, 1);
		assert.equal((await row(binned)).status, "deleting");
		assert.deepEqual(
			queue.map((event) => [
				event.body.type,
				event.body.trashMailboxId,
				event.body.trashUidValidity,
			]),
			[["EMPTY_TRASH", trash?.mailboxId, trash?.uidValidity]],
		);
	});

	for (const [setup, error, reason] of [
		["none", NoTrashMailboxError, "none"],
		["proposed", UnconfirmedTrashMailboxError, "unconfirmed"],
		["stale", StaleTrashAppointmentError, "stale"],
	] as const) {
		it(`refuses when the Trash is ${reason}`, async () => {
			await world(setup);
			const kept = trash ? await rowIn(trash, 1) : undefined;

			await assert.rejects(
				empty(),
				(thrown: unknown) =>
					thrown instanceof error &&
					thrown.publicApiError?.details?.reason === reason,
			);

			assert.equal(queue.length, 0);
			if (kept) assert.equal((await row(kept)).status, "active");
		});
	}

	it("marks settled and sync-pending rows but leaves a move into Trash alone", async () => {
		await world("flagged");
		const bin = trash as MailboxItem;
		const settled = await rowIn(bin, 5);
		const pending = await arriveAt(store, imap, account, bin, eml({}));
		const arriving = await rowIn(inbox, 10);
		await service().moveMessage(
			account.accountConfigId,
			arriving,
			bin.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);
		queue.length = 0;

		const { deletedCount } = await empty();

		assert.equal(deletedCount, 2);
		assert.equal((await row(settled)).status, "deleting");
		assert.equal((await row(pending)).status, "deleting");
		assert.equal((await row(arriving)).status, "moving");
	});

	it("reports the same count when pressed twice before the worker runs", async () => {
		await world("flagged");
		const bin = trash as MailboxItem;
		await rowIn(bin, 1);
		await rowIn(bin, 2);

		const first = await empty();
		const second = await empty();

		assert.equal(first.deletedCount, 2);
		assert.equal(second.deletedCount, 2);
		assert.equal(queue.length, 2);
	});
});

describe("a user move after Remit filed a message in Junk", () => {
	it("keeps the message in Junk when the user moves it out and back", async () => {
		await world();
		const messageId = await rowIn(junk, 7, { movedByRemit: true });
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			inbox.mailboxId,
			account.accountId,
			junk.mailboxId,
		);
		await store.message.updateUid(messageId, 8, inbox.mailboxId);
		await service().moveMessage(
			account.accountConfigId,
			messageId,
			junk.mailboxId,
			account.accountId,
			inbox.mailboxId,
		);

		const row = await store.message.get(messageId);
		assert.equal(row.movedByRemit, false);
		const decision = decidePlacement(
			row,
			"junk",
			SenderTrust.Vip,
			SenderOverride.None,
			false,
			false,
			{ state: "Rescue", cleared: "sender=vip" },
		);
		assert.equal(decision.destination, undefined);
	});
});
