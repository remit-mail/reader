import assert from "node:assert/strict";
import { it } from "node:test";
import type {
	AddressItem,
	IAddressRepository,
	ThreadMessageItem,
} from "@remit/data-ports";
import { SenderOverride, SenderTrust } from "@remit/domain-enums";
import { parseMessageBody } from "./body-parse.js";
import { readMailSenderPlacement } from "./sender-placement.js";

const placementOf = async (raw: string, flags: AddressItem["flags"]) =>
	readMailSenderPlacement(
		{
			getAddress: (async () => ({
				flags,
			})) as unknown as IAddressRepository["getAddress"],
		},
		{
			findByMessageId: async () =>
				({ fromEmail: "carol@example.com" }) as ThreadMessageItem,
		},
		"config",
		"message",
		await parseMessageBody(Buffer.from(raw)),
	);

const set = { value: true, setAt: 1, setBy: "me" };
const UNREADABLE = "From: Carol\r\n\r\nHello";

it("holds a block against the listed sender when the mail gives none", async () => {
	const { senderOverride } = await placementOf(UNREADABLE, { blocked: set });

	assert.equal(senderOverride, SenderOverride.Blocked);
});

it("gives the listed sender no trust when the mail gives none", async () => {
	const flags = { vip: set, neverSpam: set, autoArchive: set };
	const unread = await placementOf(UNREADABLE, flags);
	const known = await placementOf("From: carol@example.com\r\n\r\nHi", flags);

	assert.equal(unread.senderTrust, SenderTrust.Unknown);
	assert.equal(unread.senderOverride, SenderOverride.None);
	assert.equal(unread.autoArchive, false);
	assert.equal(known.senderTrust, SenderTrust.Vip);
	assert.equal(known.autoArchive, true);
});
