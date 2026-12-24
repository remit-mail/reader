import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem, MailboxItem } from "@remit/data-ports";
import {
	FromPlacement,
	PlacementReason,
	SenderOverride,
	SenderTrust,
} from "@remit/domain-enums";
import { parseMessageBody } from "./body-parse.js";
import { contentHashOf } from "./content-hash.js";
import type { JunkExit } from "./heuristics/classifyPlacement.js";
import { placeMessage } from "./place-message.js";
import { PlacementMoveService } from "./placement-move.js";
import { eml } from "./test-helpers/fake-imap.js";
import {
	openStore,
	type RecordingQueue,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
	seedMessage,
	silentLog,
} from "./test-helpers/test-store.js";

let store: Store;
let queue: RecordingQueue;
let account: AccountItem;
let inbox: MailboxItem;
let junk: MailboxItem;

beforeEach(async () => {
	store = await openStore();
	queue = recordingQueue();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	junk = await seedMailbox(store, account, "Junk", { specialUse: "Junk" });
});

afterEach(async () => {
	await store.close();
});

/** A cleared message shows up in Junk as a new row; returns its folder after placement. */
const arriveInJunk = async (
	uid: number,
	messageIdHeader: string,
	cleared: JunkExit["cleared"] = PlacementReason.SenderWellknown,
): Promise<string> => {
	const raw = eml({ "Message-ID": messageIdHeader });
	const { message } = await seedMessage(store, account, junk, uid);
	await placeMessage(
		{
			mailboxSpecialUseService: store.mailboxSpecialUse,
			placementMoveService: new PlacementMoveService({
				messageService: store.message,
				threadMessageService: store.threadMessage,
				markerService: store.placementMove,
				addressService: store.address,
				mailboxSpecialUseService: store.mailboxSpecialUse,
				mailboxService: store.mailbox,
				queue,
			}),
			junkRescueService: store.junkRescue,
			log: silentLog,
		},
		{
			account,
			message,
			parsed: await parseMessageBody(raw),
			contentHash: contentHashOf(raw),
			placement: FromPlacement.Junk,
			roles: { inboxMailbox: inbox, junkMailbox: junk },
			sender: {
				senderTrust: SenderTrust.Wellknown,
				senderOverride: SenderOverride.None,
				autoArchive: false,
				inboundCount: 0,
				knownSender: true,
			},
			junk: false,
			move: true,
			junkExit: { state: "Arrival", cleared },
			spamCheckKeepsOutOf: async () => [],
			now: 1,
		},
	);
	return (await store.message.get(message.messageId)).mailboxId;
};

describe("placeMessage", () => {
	it("moves a message out of Junk once and leaves it when it is put back", async () => {
		const header = "<newsletter@example.com>";

		assert.equal(await arriveInJunk(1, header), inbox.mailboxId);
		assert.equal(await arriveInJunk(2, header), junk.mailboxId);
		assert.equal(queue.sent.length, 1);
	});

	it("leaves a message whose rescue was recorded by its Message-ID header", async () => {
		const header = "<newsletter@example.com>";
		await store.junkRescue.record(account.accountId, header);

		assert.equal(await arriveInJunk(1, header), junk.mailboxId);
	});

	it("moves a recorded message out of Junk again under a Never in Spam rule", async () => {
		const header = "<newsletter@example.com>";
		await arriveInJunk(1, header);

		assert.equal(
			await arriveInJunk(2, header, PlacementReason.SenderNeverSpam),
			inbox.mailboxId,
		);
	});
});
