import assert from "node:assert/strict";
import { test } from "node:test";
<<<<<<< HEAD
import type { IMessageRepository, RowPlacement } from "@remit/data-ports";
import { departedOf, unlistedRowsOf } from "./departed-rows.js";
=======
import type { RowPlacement } from "@remit/data-ports";
import { departedOf, MIN_CUT_OFF, unlistedRowsOf } from "./departed-rows.js";
>>>>>>> next/2067-on-2081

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

test("a row without a UID has left a folder that is shown whole, and the server is never asked for UID 0", async () => {
	const asked: unknown[] = [];
	const read = async (listed: number[]) => {
		const connection = {
			fetchEnvelopeSnapshots: async (uids: number[]) => {
				asked.push(...uids);
				return [];
			},
			search: async (criteria: unknown[]) => {
				if (criteria[0] === "ALL") return listed;
				asked.push(...criteria.flat(2));
				return [];
			},
		};
		const messageService = {
			get: (async () => []) as unknown as IMessageRepository["get"],
			listUids: async () => [0, 0, 3],
			listActivePlacements: async (_: string, uids: readonly number[]) =>
				[row(0), row(0), row(3)].filter(({ uid }) => uids.includes(uid)),
		};
		const unlisted = await unlistedRowsOf(
			connection,
			messageService,
			"archive",
			{ asked: row(0), which: "All" },
		);
		return (await departedOf(connection, unlisted)).map(({ uid }) => uid);
	};

	assert.deepEqual(await read([1, 2]), [0, 0, 3]);
	// The older mails of a large folder can be out of view.
	const newest = Array.from({ length: MIN_CUT_OFF }, (_, n) => n + 10);
	assert.deepEqual(await read(newest), []);
	assert.ok(asked.includes(3));
	assert.ok(!asked.includes(0));
});
