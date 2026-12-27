import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { MailboxItem } from "@remit/data-ports";
import type {
	MailboxManagementEvent,
	MessageDeleteEvent,
	PlacementMovePushEvent,
	SyncMessageBodyEvent,
} from "../events.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { processMailboxManagement } from "./mailbox-management.js";
import { handleMessageDelete } from "./message-delete.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
import { syncMessageBody } from "./sync-message-body.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

const rawFile = (w: World, { messageId }: SeededMessage) =>
	w.client.storage.retrieveMessageBody(
		w.account.accountConfigId,
		w.account.accountId,
		messageId,
	);

/** A mail that the body job stored and then set aside, because it can't be shown. */
const quarantined = async (
	w: World,
	mailbox: MailboxItem,
): Promise<SeededMessage> => {
	const message = await w.message(mailbox);
	const event: SyncMessageBodyEvent = {
		type: "SYNC_MESSAGE_BODY",
		eventId: `evt-${message.messageId}`,
		timestamp: Date.now(),
		accountId: w.account.accountId,
		mailboxId: mailbox.mailboxId,
		messageIds: [message.messageId],
		messages: [{ messageId: message.messageId, uid: message.uid }],
	};
	await syncMessageBody(
		event,
		w.ctx({ client: { ...w.client, maxMailTextBytes: 1 } }),
		1,
	);
	const rows = await w.client.quarantine.listByAccountConfigId(
		w.account.accountConfigId,
	);
	assert.ok(rows.some(({ uid }) => uid === message.uid));
	assert.ok(await rawFile(w, message));
	return message;
};

const lastEvent = <Event>(w: World, type: string): Event => {
	const event = w.queued().findLast((body) => body.type === type);
	assert.ok(event, `a ${type} was enqueued`);
	return event as Event;
};

describe("the raw file of a quarantined mail", () => {
	it("goes when the person deletes that mail for good, and no other mail's does", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const erased = await quarantined(w, inbox);
		const kept = await quarantined(w, inbox);
		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			erased.messageId,
			w.account.accountId,
			{ permanent: true },
		);

		await handleMessageDelete(
			lastEvent<MessageDeleteEvent>(w, "MESSAGE_DELETE"),
			w.ctx(),
			1,
		);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.equal(await rawFile(w, erased), null);
		assert.ok(await rawFile(w, kept));
	});

	it("goes when a delete that stopped at the file runs again", async (t) => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const erased = await quarantined(w, inbox);
		await w.client.messageMove.deleteMessage(
			w.account.accountConfigId,
			erased.messageId,
			w.account.accountId,
			{ permanent: true },
		);
		const event = lastEvent<MessageDeleteEvent>(w, "MESSAGE_DELETE");
		const away = t.mock.method(w.client.storage, "deleteKeys", async () => {
			throw new Error("storage is away");
		});
		await assert.rejects(
			handleMessageDelete(event, w.ctx(), 1),
			/storage is away/,
		);
		away.mock.restore();
		assert.ok(await w.row(erased.messageId));

		// The server erased the mail, so the search settles the row.
		await handleMessageDelete(event, w.ctx(), 2);
		await handlePlacementMovePush(
			lastEvent<PlacementMovePushEvent>(w, "PLACEMENT_MOVE_PUSH"),
			w.ctx(),
			1,
		);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.equal(await rawFile(w, erased), null);
	});

	it("goes with its folder, and no mail of another folder's does", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const old = await w.folder("Old");
		const erased = await quarantined(w, old);
		const kept = await quarantined(w, inbox);
		await w.client.mailboxQueue.deleteMailbox(
			old.mailboxId,
			w.account.accountId,
		);

		await processMailboxManagement(
			lastEvent<MailboxManagementEvent>(w, "MAILBOX_DELETE"),
			w.ctx(),
			1,
			async () => 3,
		);

		assert.equal(await w.row(erased.messageId), undefined);
		assert.equal(await rawFile(w, erased), null);
		assert.ok(await rawFile(w, kept));
	});
});
