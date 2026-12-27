import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
	AccountItem,
	MailboxItem,
	SenderNeverSpamBackApplyEvent,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import { PlacementAction } from "@remit/domain-enums";
import {
	backApplyNeverSpam,
	type NeverSpamBackApplyDeps,
} from "./never-spam-back-apply.js";
import { eml, FakeImapServer } from "./test-helpers/fake-imap.js";
import {
	arriveAt,
	failingQueue,
	listedMail,
	moverFor,
	openStore,
	recordingQueue,
	type Store,
	seedAccount,
	seedMailbox,
} from "./test-helpers/test-store.js";

const NOW = Date.UTC(2026, 10, 11, 12);
const FRIEND = "friend@example.org";
const STRANGER = "deals@pills.example";

let store: Store;
let imap: FakeImapServer;
let account: AccountItem;
let inbox: MailboxItem;
let junk: MailboxItem;
let receipts: MailboxItem;

beforeEach(async () => {
	store = await openStore();
	imap = new FakeImapServer();
	account = await seedAccount(store);
	inbox = await seedMailbox(store, account, "INBOX");
	junk = await seedMailbox(store, account, "Junk", { specialUse: "Junk" });
	receipts = await seedMailbox(store, account, "Receipts");
	for (const mailbox of [inbox, junk, receipts]) {
		imap.addFolder(mailbox.fullPath);
	}
});

afterEach(async () => {
	await store.close();
});

const inJunk = (from: string): Promise<string> =>
	arriveAt(
		store,
		imap,
		account,
		junk,
		eml({ From: `Someone <${from}>`, Subject: "Hello" }),
	);

const event = (): SenderNeverSpamBackApplyEvent => ({
	type: "SenderNeverSpamBackApply",
	accountConfigId: account.accountConfigId,
	addressId: deriveAddressId(account.accountConfigId, FRIEND),
	normalizedEmail: FRIEND,
});

const grantNeverSpam = () =>
	store.address.mergeFlags(account.accountConfigId, event().addressId, {
		neverSpam: { value: true, setAt: NOW - 1, setBy: "user-1" },
	});

const deps = (
	moveMails: NeverSpamBackApplyDeps["moveMails"] = moverFor(store),
	fanoutQueue: NeverSpamBackApplyDeps["fanoutQueue"] = recordingQueue(),
): NeverSpamBackApplyDeps => ({
	accountService: store.account,
	addressService: store.address,
	mailboxSpecialUseService: store.mailboxSpecialUse,
	messageService: store.message,
	moveMails,
	fanoutQueue,
});

const mailboxOf = async (messageId: string): Promise<string> =>
	(await listedMail(store, messageId)).mailboxId;

describe("the never-spam back-apply (#1553)", () => {
	it("moves the sender's Junk mail to the Inbox with a never-spam verdict and leaves other senders", async () => {
		const friendMail = [
			await inJunk(FRIEND),
			await inJunk(FRIEND),
			await inJunk(FRIEND),
		];
		const strangerMail = await inJunk(STRANGER);
		await grantNeverSpam();

		const result = await backApplyNeverSpam(deps(), event(), NOW);

		assert.deepEqual(result, { outcome: "Done", moved: 3, skipped: 0 });
		for (const messageId of friendMail) {
			const row = await listedMail(store, messageId);
			assert.equal(row.mailboxId, inbox.mailboxId);
			assert.equal(row.movedByRemit, true);
			assert.equal(row.placementDecidedAt, NOW);
			assert.equal(row.placementVerdict?.action, PlacementAction.MoveToInbox);
			assert.equal(row.placementVerdict?.fromPlacement, "junk");
			assert.deepEqual(row.placementVerdict?.reasons, ["sender=never-spam"]);
		}
		assert.equal(await mailboxOf(strangerMail), junk.mailboxId);
	});

	it("counts a message a user moved after the selection as skipped and leaves it", async () => {
		const messageId = await inJunk(FRIEND);
		await grantNeverSpam();
		const byRemit = moverFor(store);

		const result = await backApplyNeverSpam(
			deps(async (...move) => {
				await moverFor(store)(account.accountId, [messageId], {
					to: receipts.mailboxId,
				});
				return byRemit(...move);
			}),
			event(),
			NOW,
		);

		assert.deepEqual(result, { outcome: "Done", moved: 0, skipped: 1 });
		const row = await listedMail(store, messageId);
		assert.equal(row.mailboxId, receipts.mailboxId);
		assert.equal(row.movedByRemit, false);
		assert.equal(row.placementVerdict, undefined);
	});

	it("sends the job again of a mail that is still in Junk on the server", async () => {
		const messageId = await inJunk(FRIEND);
		await grantNeverSpam();
		const down = failingQueue(new Error("queue down"));
		await assert.rejects(
			backApplyNeverSpam(deps(moverFor(store, down)), event(), NOW),
			/queue down/,
		);
		assert.equal(await mailboxOf(messageId), junk.mailboxId);

		const queue = recordingQueue();
		await backApplyNeverSpam(deps(moverFor(store, queue)), event(), NOW);

		assert.equal(await mailboxOf(messageId), inbox.mailboxId);
		assert.deepEqual(
			queue.sent.map(({ body }) => [body.type, body.messageId]),
			[["MOVE_MAIL", messageId]],
		);
	});

	it("re-enqueues itself while a delivery fills its batch and stops once one does not", async () => {
		for (let i = 0; i < 501; i += 1) {
			await inJunk(FRIEND);
		}
		await grantNeverSpam();
		const fanout = recordingQueue();

		const first = await backApplyNeverSpam(
			deps(moverFor(store), fanout),
			event(),
			NOW,
		);

		assert.deepEqual(first, { outcome: "Continued", moved: 500, skipped: 0 });
		assert.deepEqual(
			fanout.sent.map((message) => message.body),
			[event()],
		);

		const second = await backApplyNeverSpam(
			deps(moverFor(store), fanout),
			event(),
			NOW,
		);

		assert.deepEqual(second, { outcome: "Done", moved: 1, skipped: 0 });
		assert.equal(fanout.sent.length, 1);
	});

	it("moves nothing once the flag is off again before delivery", async () => {
		const messageId = await inJunk(FRIEND);
		await grantNeverSpam();
		await store.address.mergeFlags(account.accountConfigId, event().addressId, {
			neverSpam: null,
		});

		const result = await backApplyNeverSpam(deps(), event(), NOW);

		assert.deepEqual(result, { outcome: "FlagCleared", moved: 0, skipped: 0 });
		assert.equal(await mailboxOf(messageId), junk.mailboxId);
	});
});
