import assert from "node:assert/strict";
import { test } from "node:test";
import type { RowPlacement } from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import { departedOf, unlistedRowsOf } from "./departed-rows.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	openStore,
	seedAccount,
	seedMailbox,
	seedMessage,
} from "./test-helpers/test-store.js";

test("a mail that a move brings while the folder is read has not left it", async (t) => {
	const store = await openStore();
	t.after(() => store.close());
	const account = await seedAccount(store);
	const inbox = await seedMailbox(store, account, "INBOX");
	const { mailboxId } = await seedMailbox(store, account, "Archive");
	const erased = await seedMessage(store, account, { mailboxId }, 1);
	// The move has given its row the new folder, and the row still has its old number.
	const moved = await seedMessage(store, account, { mailboxId }, 2, {
		message: {
			status: MessageStatus.moving,
			originalMailboxId: inbox.mailboxId,
			originalUid: 2,
		},
	});
	const imap = new FakeImapServer();
	imap.addFolder("Archive");
	const connection = imap.connection();
	await connection.openBox("Archive", true);

	// The mail arrives with that same number right after the server says what is gone.
	const listed = new Set(await connection.search(["ALL"]));
	const unlisted: RowPlacement[] = [];
	for await (const rows of unlistedRowsOf(
		listed,
		store.message,
		mailboxId,
		"All",
	)) {
		unlisted.push(...rows);
	}
	const departed = await departedOf(
		{
			search: async (criteria) => {
				const uids = await connection.search(criteria);
				if (criteria[0] !== "ALL") {
					imap.deliver("Archive", eml({}), { uid: 2 });
					await store.message.updateUid(moved.message.messageId, 2, mailboxId);
				}
				return uids;
			},
			fetchEnvelopeSnapshots: connection.fetchEnvelopeSnapshots,
		},
		unlisted,
	);

	assert.deepEqual(
		departed.map(({ messageId }) => messageId),
		[erased.message.messageId],
	);
});
