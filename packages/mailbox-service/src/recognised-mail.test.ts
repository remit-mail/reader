import assert from "node:assert/strict";
import { it } from "node:test";
import type { IdentityCandidate } from "@remit/data-ports";
import { recognisedUids } from "./recognised-mail.js";
import type { ImapEnvelopeSnapshot } from "./types.js";

const DATE = "Tue, 14 Nov 2023 22:13:20 +0000";

const row = (messageId: string, uid: number, sentAs = messageId) =>
	({
		messageId,
		uid,
		messageIdHeader: `<${sentAs}@example.com>`,
		sentDate: Date.parse(DATE),
		rfc822Size: 100,
	}) as IdentityCandidate;

const served = (uid: number, sentAs: string, size = 100) =>
	({
		uid,
		envelope: { messageId: `<${sentAs}@example.com>`, date: DATE },
		internalDate: new Date(DATE),
		size,
	}) as ImapEnvelopeSnapshot;

const recognise = async (
	rows: IdentityCandidate[],
	mails: ImapEnvelopeSnapshot[],
) => {
	const { recognised, unproven } = await recognisedUids(
		{
			listIdentityCandidates: async (_config, _account, _dates, ids) =>
				rows.filter(({ messageId }) => ids.includes(messageId)),
		},
		{ accountConfigId: "config", accountId: "account" },
		{
			fetchEnvelopeSnapshots: async (uids) =>
				mails.filter(({ uid }) => uids.includes(uid)),
		},
		rows,
	);
	return { recognised: [...recognised], unproven: [...unproven] };
};

it("answers the UIDs where the only row describes the mail that is there", async () => {
	assert.deepEqual(
		await recognise(
			[
				row("a", 1),
				row("b", 2),
				row("c", 3),
				row("d", 4),
				row("e", 5),
				row("f", 5, "e"),
			],
			[served(1, "a"), served(2, "x"), served(3, "c", 99), served(5, "e")],
		),
		{ recognised: [1], unproven: [2, 4] },
	);
});

it("asks for the mail of a large folder in pieces", async () => {
	const uids = Array.from({ length: 1001 }, (_, index) => index + 1);
	assert.deepEqual(
		await recognise(
			uids.map((uid) => row(`m${uid}`, uid)),
			uids.map((uid) => served(uid, `m${uid}`)),
		),
		{ recognised: uids, unproven: [] },
	);
});
