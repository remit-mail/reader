import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RowToRebuild } from "@remit/data-ports";
import {
	type CursorRebuildSnapshot,
	matchCursorRebuild,
} from "./mailbox-cursor-rebuild.js";

const ARRIVED = 1_700_000_000_000;

const row = (over: Partial<RowToRebuild> = {}): RowToRebuild => ({
	messageId: "msg-1",
	messageIdHeader: "<a@example.com>",
	sentDate: ARRIVED,
	rfc822Size: 100,
	internalDate: ARRIVED,
	uid: 10,
	isListed: true,
	...over,
});

const snapshot = (
	over: Partial<CursorRebuildSnapshot> = {},
): CursorRebuildSnapshot => ({
	uid: 10,
	messageIdHeader: "<a@example.com>",
	sentDate: ARRIVED,
	rfc822Size: 100,
	internalDate: ARRIVED,
	...over,
});

const match = (snapshots: CursorRebuildSnapshot[], rows: RowToRebuild[]) => {
	const { matched, newUids, inDoubt, gone } = matchCursorRebuild(
		snapshots,
		rows,
	);
	return {
		matched: Object.fromEntries(
			matched.map(({ messageId, newUid }) => [messageId, newUid]),
		),
		newUids,
		inDoubt: inDoubt.map(({ messageId }) => messageId),
		gone: gone.map(({ messageId }) => messageId),
	};
};

describe("matchCursorRebuild", () => {
	it("tells the rows that moved from new mail and from mail that is gone", () => {
		assert.deepEqual(
			match(
				[
					snapshot({ uid: 105, messageIdHeader: "<keep@example.com>" }),
					snapshot({ uid: 200, messageIdHeader: "<new@example.com>" }),
				],
				[
					row({ messageId: "keep", messageIdHeader: "<keep@example.com>" }),
					row({ messageId: "gone", messageIdHeader: "<gone@example.com>" }),
				],
			),
			{ matched: { keep: 105 }, newUids: [200], inDoubt: [], gone: ["gone"] },
		);
	});

	it("has sync list a row again that lost its listing", () => {
		assert.deepEqual(
			match([snapshot({ uid: 55 })], [row({ isListed: false })]),
			{
				matched: { "msg-1": 55 },
				newUids: [55],
				inDoubt: [],
				gone: [],
			},
		);
	});

	it("knows a mail by its Message-ID, envelope and size when the arrival time changed", () => {
		assert.deepEqual(
			match([snapshot({ uid: 55, internalDate: 1 })], [row()]).matched,
			{ "msg-1": 55 },
		);
	});

	it("needs the arrival time too for a mail without a Message-ID", () => {
		const bare = { messageIdHeader: "" };
		assert.deepEqual(match([snapshot({ uid: 77, ...bare })], [row(bare)]), {
			matched: { "msg-1": 77 },
			newUids: [],
			inDoubt: [],
			gone: [],
		});
		assert.deepEqual(
			match([snapshot({ uid: 77, internalDate: 1, ...bare })], [row(bare)]),
			{ matched: {}, newUids: [77], inDoubt: ["msg-1"], gone: [] },
		);
	});

	it("leaves a row in doubt when a mail has its Message-ID and another size", () => {
		assert.deepEqual(match([snapshot({ uid: 50, rfc822Size: 101 })], [row()]), {
			matched: {},
			newUids: [50],
			inDoubt: ["msg-1"],
			gone: [],
		});
	});

	it("tells two mails with one Message-ID apart by size, and by arrival time", () => {
		assert.deepEqual(
			match(
				[
					snapshot({ uid: 50, rfc822Size: 200 }),
					snapshot({ uid: 51 }),
					snapshot({ uid: 52, internalDate: ARRIVED + 1 }),
				],
				[
					row({ messageId: "small" }),
					row({ messageId: "large", rfc822Size: 200 }),
					row({ messageId: "late", internalDate: ARRIVED + 1 }),
				],
			).matched,
			{ small: 51, large: 50, late: 52 },
		);
	});

	it("never picks one of two rows that look the same", () => {
		assert.deepEqual(
			match(
				[snapshot({ uid: 50 })],
				[row({ messageId: "one" }), row({ messageId: "two" })],
			),
			{ matched: {}, newUids: [50], inDoubt: ["one", "two"], gone: [] },
		);
	});
});
