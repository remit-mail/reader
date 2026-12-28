/** A mark that a person sets in another mail app shows in Remit, also where the server has no change counter. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { openStore, type World } from "../test-helpers/test-world.js";
import { syncMailboxes } from "./sync-mailboxes.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

/** One sync of the folder list, and all rounds that it asks for. */
const syncFolders = async (w: World): Promise<void> => {
	await syncMailboxes(
		{
			type: "SYNC_MAILBOXES",
			explicitRequest: true,
			eventId: "folder sync",
			timestamp: Date.now(),
			accountId: w.account.accountId,
		},
		w.ctx(),
	);
	await w.syncQueued();
};

const shown = async (w: World, messageId: string) => {
	const [listing] = await w.client.threadMessage.findAllByMessageId(
		w.account.accountConfigId,
		messageId,
	);
	const flags = await w.client.messageFlag.getFlags(messageId);
	return {
		isRead: listing?.isRead,
		hasStars: listing?.hasStars,
		star: listing?.star,
		flags: flags.map(({ flagName }) => flagName).sort(),
	};
};

const PLAIN = { isRead: false, hasStars: false, star: "none", flags: [] };

for (const condstore of [true, false]) {
	describe(`a mark set in another mail app, ${condstore ? "with" : "without"} a change counter`, () => {
		it("read, unread, star on and star off show after the next sync", async () => {
			const w = await store.world();
			w.imap.condstore = condstore;
			const inbox = await w.folder("INBOX");
			const { uid, messageId } = await w.message(inbox);
			await w.message(inbox);
			await syncFolders(w);
			assert.deepEqual(await shown(w, messageId), PLAIN);

			w.imap.store("INBOX", [uid], ["\\Seen"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).isRead, true, "read");

			w.imap.store("INBOX", [uid], ["\\Seen", "\\Flagged"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).hasStars, true, "star on");

			w.imap.store("INBOX", [uid], ["\\Seen"]);
			await syncFolders(w);
			assert.equal((await shown(w, messageId)).hasStars, false, "star off");

			w.imap.store("INBOX", [uid], []);
			await syncFolders(w);
			assert.deepEqual(await shown(w, messageId), PLAIN);
			assert.deepEqual(w.imap.commands("STORE"), []);
		});
	});
}
