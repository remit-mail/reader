import assert from "node:assert/strict";
import { test } from "node:test";
import type { RowPlacement } from "@remit/data-ports";
import { MessageStatus } from "@remit/domain-enums";
import {
	departedOf,
	MIN_CUT_OFF,
	stillUnlistedOf,
	unlistedRowsOf,
} from "./departed-rows.js";
import { ENVELOPES_PER_FETCH } from "./find-mail.js";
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
		"Settled",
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

test("every row without a UID is found in a folder that is shown whole, and the server is never asked for UID 0", async (t) => {
	const store = await openStore();
	t.after(() => store.close());
	const account = await seedAccount(store);
	const { mailboxId } = await seedMailbox(store, account, "Archive");
	const seeded: string[] = [];
	for (let n = 0; n <= ENVELOPES_PER_FETCH; n++) {
		const { message } = await seedMessage(store, account, { mailboxId }, 0);
		seeded.push(message.messageId);
	}
	const last = await seedMessage(store, account, { mailboxId }, 3);
	const numbered = last.message.messageId;
	const asked: number[] = [];
	const connection = {
		fetchEnvelopeSnapshots: async (uids: number[]) => {
			asked.push(...uids);
			return [];
		},
		search: async () => [],
	};
	const departed = async (
		listed: number[],
		among?: ReadonlyMap<string, number>,
	) => {
		const ids: string[] = [];
		const shown = new Set(listed);
		for await (const some of among
			? [await stillUnlistedOf(shown, store.message, mailboxId, among)]
			: unlistedRowsOf(shown, store.message, mailboxId, "Settled")) {
			for (const { messageId } of await departedOf(connection, some)) {
				ids.push(messageId);
			}
		}
		return ids;
	};

	assert.deepEqual(await departed([1, 2]), [...seeded, numbered]);
	const [first = ""] = seeded;
	const among = new Map([
		[first, 0],
		[numbered, 4],
	]);
	assert.deepEqual(await departed([1, 2], among), [first]);
	// The older mails of a large folder can be out of view.
	const newest = Array.from({ length: MIN_CUT_OFF }, (_, n) => n + 10);
	assert.deepEqual(await departed(newest), []);
	assert.deepEqual(await departed(newest, among), []);
	assert.deepEqual(new Set(asked), new Set([3]));
});
