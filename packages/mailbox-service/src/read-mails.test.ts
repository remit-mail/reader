import assert from "node:assert/strict";
import { test } from "node:test";
import { readMails } from "./find-mail.js";
import type { ImapMessage } from "./types.js";

const mail = (uid: number) =>
	({ uid, envelope: {}, internalDate: new Date(0) }) as ImapMessage;

test("a mail that arrives while the folder is read is read too", async () => {
	const shown = new Set([1]);
	const connection = {
		fetchEnvelopeSnapshots: async (uids: number[]) => {
			const served = uids.filter((uid) => shown.has(uid)).map(mail);
			shown.add(2);
			return served;
		},
		// Its search can run behind the mail as well.
		search: async () => [],
	};

	const read = await readMails(connection, [1, 2]);

	assert.deepEqual(
		read.map(({ uid }) => uid),
		[1, 2],
	);
});

test("a mail that is there and is never served fails the read", async () => {
	const connection = {
		fetchEnvelopeSnapshots: async (uids: number[]) =>
			uids.filter((uid) => uid !== 2).map(mail),
		search: async () => [2],
	};

	await assert.rejects(readMails(connection, [1, 2]), /no envelope/);
});
