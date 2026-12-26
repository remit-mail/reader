import assert from "node:assert/strict";
import { test } from "node:test";
import type { IMessageRepository, RowPlacement } from "@remit/data-ports";
import { departedOf, unlistedRowsOf } from "./departed-rows.js";

const row = (uid: number) => ({ uid, status: "active" }) as RowPlacement;

test("a mail that a move brings while the folder is read has not left it", async () => {
	const rows = [row(1)];
	const messageService = {
		get: (async () => []) as unknown as IMessageRepository["get"],
		// The row of the move has the new folder, and still its old number 2.
		listUids: async () => [1, 2],
		listActivePlacements: async (_mailboxId: string, uids: readonly number[]) =>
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

	const unlisted = await unlistedRowsOf(connection, messageService, "archive", {
		which: "All",
	});
	const departed = await departedOf(connection, unlisted);

	assert.deepEqual(
		departed.map(({ uid }) => uid),
		[1],
	);
});
