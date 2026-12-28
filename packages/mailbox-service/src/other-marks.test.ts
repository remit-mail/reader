import assert from "node:assert/strict";
import { it } from "node:test";
import type { ShownMarks } from "@remit/data-ports";
import { findOtherMarks } from "./other-marks.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";

const FOLDER = { mailboxId: "inbox", fullPath: "INBOX", uidValidity: 7 };

/** A folder that another app marked as read. The list shows all of it as unread. */
const readElsewhere = (count: number) => {
	const imap = new FakeImapServer();
	imap.condstore = false;
	imap.addFolder("INBOX", { uidValidity: 7 });
	for (let uid = 1; uid <= count; uid += 1) {
		imap.deliver("INBOX", eml({}), { flags: ["\\Seen"] });
	}
	const lookups: number[] = [];
	const uids = Array.from({ length: count }, (_, at) => at + 1);
	const messages = {
		listUnreadUids: async () => uids,
		listShownMarks: async (_: string, asked: readonly number[]) => {
			lookups.push(asked.length);
			return asked.map(
				(uid): ShownMarks => ({
					messageId: `${uid}`,
					threadMessageId: `${uid}`,
					uid,
					isRead: false,
					hasStars: false,
					star: "none",
				}),
			);
		},
	};
	const find = (limit: number, uidValidity = 7) =>
		findOtherMarks(
			imap.connection(),
			messages,
			"config",
			{ ...FOLDER, uidValidity },
			new Set(),
			undefined,
			limit,
		);
	return { find, lookups };
};

it("finds the newest mails first, and looks up no more than it needs", async () => {
	const { find, lookups } = readElsewhere(2500);

	const found = await find(3);

	assert.deepEqual(
		found.map(({ uid }) => uid),
		[2500, 2499, 2498],
	);
	assert.deepEqual(lookups, [1000]);
	assert.equal((await find(5000)).length, 2500);
});

it("compares nothing with a folder that was renumbered", async () => {
	assert.deepEqual(await readElsewhere(2).find(5, 8), []);
});
