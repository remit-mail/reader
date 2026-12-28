import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import { MailboxSpecialUse } from "@remit/domain-enums";
import { CHANGE_LOST_MS, PlacementMoveService } from "@remit/mailbox-service";
import { beforeNext } from "@remit/mailbox-service/test-helpers/test-store";
import type { FlagPushEvent, PlacementMovePushEvent } from "../events.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { handleFlagPush } from "./flag-push.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMailboxes } from "./sync-mailboxes.js";

const SEEN = "\\Seen";
const LAST_TRY = 3;

let store: Awaited<ReturnType<typeof openStore>>;
let w: World;
let inbox: MailboxItem;
let message: SeededMessage;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const arrange = async () => {
	w = await store.world();
	inbox = await w.folder("INBOX");
	message = await w.message(inbox);
};

const lastJob = <T>(type: string): T =>
	w
		.queued()
		.filter((body) => body.type === type)
		.at(-1) as T;

const change = (input: { isRead?: boolean; isStarred?: boolean }) =>
	w.client.flagQueue.updateFlags(
		w.account.accountConfigId,
		message.messageId,
		w.account.accountId,
		input,
	);

const read = async (): Promise<FlagPushEvent> => {
	await change({ isRead: true });
	return lastJob("FLAG_PUSH");
};

const push = (job: FlagPushEvent, receiveCount = 1, ctx = w.ctx()) =>
	handleFlagPush(job, ctx, receiveCount);

const shown = async () => {
	const { accountConfigId, accountId } = w.account;
	const row = await w.client.threadMessage.findByMessageId(
		accountConfigId,
		message.messageId,
	);
	return {
		isRead: row?.isRead,
		star: row?.star,
		waiting: (await w.client.flagPush.listByAccountId(accountId)).length,
		isTold: (await w.undoneAt()) !== undefined,
	};
};

/** The mail server can't be reached. */
const away = () =>
	w.connectVia(() => ({
		getConnection: async () => {
			throw new Error("ECONNREFUSED");
		},
		disconnect: async () => {},
	}));

const starByOther = async () => {
	w.imap.store("INBOX", [message.uid], ["\\Flagged"]);
	await w.sync(inbox.mailboxId);
};

const asOnServer = { isRead: false, star: "none", waiting: 0, isTold: true };

const isReadOnServer = (path: string) =>
	w.imap.messages(path).map(({ flags }) => flags.includes(SEEN));

describe("a read or star change", () => {
	it("reaches the server and no longer waits", async () => {
		await arrange();

		await push(await read());

		assert.deepEqual(isReadOnServer("INBOX"), [true]);
		assert.equal((await shown()).waiting, 0);
	});

	it("goes back at once when the server does not take it", async () => {
		for (const input of [{ isRead: true }, { isStarred: true }]) {
			await arrange();
			await change(input);
			w.imap.ignoreNext.add("STORE");

			await push(lastJob("FLAG_PUSH"));

			assert.deepEqual(await shown(), asOnServer);
		}
	});

	it("is tried again while the server is away, and goes back after the last try", async () => {
		await arrange();
		const job = await read();
		const pool = away();

		await assert.rejects(push(job, 1, w.ctx({ pool })), /ECONNREFUSED/);
		assert.equal((await shown()).waiting, 1);
		await push(job, LAST_TRY, w.ctx({ pool }));

		assert.deepEqual(await shown(), asOnServer);
	});

	it("goes back to what the server has, also after a second change or one of another program", async () => {
		for (const [second, expected] of [
			[() => change({ isStarred: false }), { star: "none", isTold: false }],
			[starByOther, { star: "yellow", isTold: false }],
			[async () => {}, { star: "none", isTold: true }],
		] as const) {
			await arrange();
			await change({ isStarred: true });
			await second();

			await push(lastJob("FLAG_PUSH"), LAST_TRY, w.ctx({ pool: away() }));

			const { star, isTold, waiting } = await shown();
			assert.deepEqual({ star, isTold }, expected);
			assert.equal(waiting, 0);
		}
	});

	it("goes back when another program took the mail or the server renumbered the folder", async () => {
		for (const happens of [
			() => w.imap.expunge("INBOX", message.uid),
			() => w.imap.setUidValidity("INBOX", 2),
		]) {
			await arrange();
			const job = await read();
			happens();

			await push(job);

			assert.deepEqual(await shown(), asOnServer);
		}
	});

	it("reaches the mail before and after Remit's own move of it", async () => {
		for (const isMovedFirst of [false, true]) {
			await arrange();
			const junk = await w.folder("Junk", {
				specialUse: MailboxSpecialUse.Junk,
			});
			await new PlacementMoveService({
				messageService: w.client.message,
				markerService: w.client.placementMove,
				addressService: w.client.address,
				mailboxSpecialUseService: w.client.mailboxSpecialUse,
				mailboxService: w.client.mailbox,
				queue: w.client.queues.messageManagement,
			}).moveMessage(
				w.account.accountConfigId,
				message.messageId,
				junk.mailboxId,
				w.account.accountId,
				inbox.mailboxId,
			);
			const move = lastJob<PlacementMovePushEvent>("PLACEMENT_MOVE_PUSH");
			const job = await read();

			if (isMovedFirst) await handlePlacementMovePush(move, w.ctx(), 1);
			await push(job);
			if (!isMovedFirst) await handlePlacementMovePush(move, w.ctx(), 1);

			assert.deepEqual(isReadOnServer("Junk"), [true]);
			assert.equal((await shown()).waiting, 0);
		}
	});

	it("leaves alone what the person changed while it was sent", async () => {
		await arrange();
		const job = await read();
		beforeNext(w.client.flagPush, "delete", () => change({ isRead: false }));

		await push(job);
		await push(lastJob("FLAG_PUSH"));

		assert.deepEqual(isReadOnServer("INBOX"), [false]);
		assert.equal((await shown()).isRead, false);
	});

	it("goes back when it could not be queued, and the caller hears of it", async () => {
		await arrange();
		w.refuseSends(new Error("queue down"));

		await assert.rejects(read(), /queue down/);

		const { isRead, waiting } = await shown();
		assert.deepEqual({ isRead, waiting }, { isRead: false, waiting: 0 });
	});

	it("goes back by a sync round when its job got lost", async (t) => {
		await arrange();
		await read();
		t.mock.timers.enable({
			apis: ["Date"],
			now: Date.now() + CHANGE_LOST_MS + 1,
		});

		await syncMailboxes(
			{
				type: "SYNC_MAILBOXES",
				explicitRequest: true,
				eventId: "round",
				timestamp: Date.now(),
				accountId: w.account.accountId,
			},
			w.ctx(),
		);

		assert.deepEqual(await shown(), asOnServer);
	});
});
