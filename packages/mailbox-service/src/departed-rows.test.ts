import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageItem } from "@remit/data-ports";
import { departedRowsOf } from "./departed-rows.js";

const row = (uid: number) => ({ uid, status: "active" }) as MessageItem;

test("a mail that a move brings while the folder is read has not left it", async () => {
	const rows = [row(1)];
	const messageService = {
		// The row of the move has the new folder, and still its old number 2.
		listUids: async () => [1, 2],
		listByUids: async (_mailboxId: string, uids: number[]) =>
			rows.filter(({ uid }) => uids.includes(uid)),
	};
	const connection = {
		fetchEnvelopeSnapshots: async () => [],
		search: async ([asked]: unknown[]) => {
			if (asked === "ALL") return [];
			// The mail arrives as 2 right after this answer, and its row says so.
			rows.push(row(2));
			return [];
		},
	};

	const departed = await departedRowsOf(connection, messageService, "archive");

	assert.deepEqual(
		departed.map(({ uid }) => uid),
		[1],
	);
});
