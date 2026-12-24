import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
	filterRuleFromClauses,
	type MailboxItem,
	type UpdateAccountInput,
} from "@remit/data-ports";
import {
	AccountAuthType,
	FilterClauseField,
	FilterMatchOperator,
	FilterScope,
	MailboxCursorState,
	MessageStatus,
} from "@remit/domain-enums";
import {
	encryptRefreshToken,
	isMessageBodySyncBroken,
} from "@remit/mailbox-service";
import { defaultImapWorkerConfig } from "../context.js";
import type { SyncMessageBodyEvent } from "../events.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { syncMessageBody } from "./sync-message-body.js";

let store: Awaited<ReturnType<typeof openStore>>;

before(async () => {
	store = await openStore();
});

after(() => store.close());

interface Arranged {
	w: World;
	inbox: MailboxItem;
	message: SeededMessage;
	event: SyncMessageBodyEvent;
}

const arrange = async (): Promise<Arranged> => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const message = await w.message(inbox);
	return {
		w,
		inbox,
		message,
		event: {
			type: "SYNC_MESSAGE_BODY",
			eventId: `evt-${message.messageId}`,
			timestamp: Date.now(),
			accountId: w.account.accountId,
			mailboxId: inbox.mailboxId,
			messageIds: [message.messageId],
			messages: [{ messageId: message.messageId, uid: message.uid }],
		},
	};
};

const run = (a: Arranged, receiveCount = 1) =>
	syncMessageBody(a.event, a.w.ctx(), receiveCount);

const bodyFetches = (a: Arranged): string[] => a.w.imap.commands("BODY");

describe("a body sync", () => {
	it("fetches the body and stores it against the message", async () => {
		const a = await arrange();

		await run(a);

		assert.equal(bodyFetches(a).length, 1);
		assert.ok((await a.w.row(a.message.messageId))?.bodyStorageKey);
	});

	// Issue #1270: swallowing the failure into a fresh enqueue meant the queue's
	// own redelivery and dead-letter queue never engaged.
	it("throws within the budget when the server cannot return the body, so the queue redelivers", async () => {
		const a = await arrange();
		a.w.imap.failNext.BODY = new Error("Connection reset");

		await assert.rejects(run(a), /Connection reset/);

		assert.equal(
			(await a.w.row(a.message.messageId))?.bodyStorageKey,
			undefined,
		);
	});

	it("acks without connecting when the mailbox was deleted", async () => {
		const a = await arrange();
		await a.w.client.mailbox.delete(a.w.account.accountId, a.inbox.mailboxId);

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});

	it("fetches nothing while the cursor is rebuilding", async () => {
		const a = await arrange();
		await a.w.client.mailbox.update(a.w.account.accountId, a.inbox.mailboxId, {
			cursorState: MailboxCursorState.rebuilding,
		});

		await run(a);

		assert.equal(a.w.imap.connections, 0);
	});

	it("fetches nothing when the mailbox's UIDVALIDITY changed under it", async () => {
		const a = await arrange();
		a.w.imap.setUidValidity("INBOX", 2);

		await run(a);

		assert.deepEqual(bodyFetches(a), []);
		assert.equal(
			(await a.w.row(a.message.messageId))?.bodyStorageKey,
			undefined,
		);
	});
});

const batchOf = (
	w: World,
	inbox: MailboxItem,
	messages: SeededMessage[],
): SyncMessageBodyEvent => ({
	type: "SYNC_MESSAGE_BODY",
	eventId: `evt-${messages.map((m) => m.messageId).join("-")}`,
	timestamp: Date.now(),
	accountId: w.account.accountId,
	mailboxId: inbox.mailboxId,
	messageIds: messages.map((m) => m.messageId),
	messages: messages.map((m) => ({ messageId: m.messageId, uid: m.uid })),
});

const runBatch = (w: World, event: SyncMessageBodyEvent, receiveCount = 1) =>
	syncMessageBody(event, w.ctx(), receiveCount);

const runBatchOneAtATime = (w: World, event: SyncMessageBodyEvent) => {
	const ctx = w.ctx();
	return syncMessageBody(
		event,
		{ ...ctx, config: { ...ctx.config, bodyProcessConcurrency: 1 } },
		1,
	);
};

const arrangeFiling = async () => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const travel = await w.folder("Travel");
	await w.client.filter.create({
		accountConfigId: w.account.accountConfigId,
		name: "From a friend",
		scope: FilterScope.Standing,
		rule: filterRuleFromClauses({
			matchOperator: FilterMatchOperator.And,
			literalClauses: [
				{ field: FilterClauseField.From, value: "friend@example.com" },
			],
		}),
		actionMailboxId: travel.mailboxId,
	});
	// Delivered after the filter was set, the only mail a filter files.
	const first = await w.message(inbox, { internalDate: new Date() });
	const second = await w.message(inbox, { internalDate: new Date() });
	return {
		w,
		travel,
		first,
		second,
		event: batchOf(w, inbox, [first, second]),
	};
};

describe("a body batch whose filter files mail while the queue is refusing", () => {
	it("stores no body for a filing it cannot enqueue, whichever store runs first", async () => {
		const { w, first, second, event } = await arrangeFiling();
		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));

		await assert.rejects(runBatch(w, event), /ECONNREFUSED/);

		for (const message of [first, second]) {
			assert.equal((await w.row(message.messageId))?.bodyStorageKey, undefined);
			assert.equal(
				(await w.client.placementMove.find(message.messageId))?.state,
				"pending",
			);
		}
	});

	it("stops at the first filing it cannot enqueue when stores run one at a time", async () => {
		const { w, first, second, event } = await arrangeFiling();
		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));

		await assert.rejects(runBatchOneAtATime(w, event), /ECONNREFUSED/);

		const untouched = await w.row(second.messageId);
		assert.equal(untouched?.status, MessageStatus.active);
		assert.equal(untouched?.bodyStorageKey, undefined);
		assert.equal(await w.client.placementMove.find(second.messageId), null);
		assert.equal(
			(await w.client.placementMove.find(first.messageId))?.state,
			"pending",
		);
	});

	it("files and stores the whole batch on the redelivery once the queue accepts", async () => {
		const { w, travel, first, second, event } = await arrangeFiling();
		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));
		await assert.rejects(runBatch(w, event), /ECONNREFUSED/);

		w.refuseSends(undefined);
		await runBatch(w, event, 2);

		for (const message of [first, second]) {
			const row = await w.row(message.messageId);
			assert.equal(row?.mailboxId, travel.mailboxId);
			assert.ok(row?.bodyStorageKey, `${message.messageId} body stored`);
			assert.equal(row?.movedByRemit, true);
			assert.equal(row?.filterMove?.sourceMailboxId, event.mailboxId);
			assert.equal(
				(await w.client.placementMove.find(message.messageId))?.state,
				"queued",
			);
		}
	});
});

describe("a body batch on its last attempt while the queue is refusing", () => {
	it("throws, so the batch dead-letters instead of its messages being marked broken", async () => {
		const { w, first: message, event } = await arrangeFiling();
		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));

		await assert.rejects(
			runBatch(w, event, defaultImapWorkerConfig.attempts.body),
			/ECONNREFUSED/,
		);

		assert.equal(
			await isMessageBodySyncBroken(
				w.client.storage,
				w.account.accountConfigId,
				w.account.accountId,
				message.messageId,
			),
			false,
		);
	});
});

const startMove = (
	w: World,
	message: SeededMessage,
	from: MailboxItem,
	to: MailboxItem,
) =>
	w.client.message.transitionPlacement(
		message.messageId,
		{
			status: MessageStatus.active,
			mailboxId: from.mailboxId,
			uid: message.uid,
		},
		{
			mailboxId: to.mailboxId,
			status: MessageStatus.moving,
			originalMailboxId: from.mailboxId,
			originalUid: message.uid,
		},
	);

describe("a body batch that has gone stale", () => {
	it("does not fetch a message from a folder its confirmed move took it out of", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const travel = await w.folder("Travel");
		const moved = await w.message(inbox);
		const neighbour = await w.message(inbox);
		await startMove(w, moved, inbox, travel);
		await w.client.message.updateUid(
			moved.messageId,
			neighbour.uid,
			travel.mailboxId,
		);

		await runBatch(w, batchOf(w, inbox, [moved]));

		assert.deepEqual(w.imap.commands("BODY"), []);
		assert.equal((await w.row(moved.messageId))?.bodyStorageKey, undefined);
	});

	it("fetches a message whose move has not confirmed from the folder its uid is in", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const travel = await w.folder("Travel");
		const filing = await w.message(inbox);
		await startMove(w, filing, inbox, travel);

		await runBatch(w, batchOf(w, inbox, [filing]));

		assert.equal(w.imap.commands("BODY").length, 1);
		assert.ok((await w.row(filing.messageId))?.bodyStorageKey);
	});

	it("acks a batch whose message row has been deleted since", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const gone = await w.message(inbox);
		await w.client.message.delete(gone.messageId);

		await runBatch(w, batchOf(w, inbox, [gone]));

		assert.equal(w.imap.connections, 0);
	});
});

describe("the next mail of a sender the person reported", () => {
	const reportAndReceive = async (
		imapHost: string,
		signIn: Pick<UpdateAccountInput, "authType" | "provider">,
	) => {
		const w = await store.world(undefined, { imapHost });
		const inbox = await w.folder("INBOX");
		const junk = await w.folder("Spam", { specialUse: "Junk" });
		const reported = await w.message(inbox);
		await w.client.spamReport.reportSpam({
			accountConfigId: w.account.accountConfigId,
			accountId: w.account.accountId,
			messageId: reported.messageId,
			setBy: "user-1",
		});
		const next = await w.message(inbox);
		await w.client.account.update(w.account.accountId, {
			...signIn,
			oauthRefreshTokenHash: await encryptRefreshToken(
				"refresh-token",
				w.client.secrets,
			),
		});
		await syncMessageBody(
			batchOf(w, inbox, [next]),
			w.ctx({
				oauth: {
					getAccessToken: async () => ({
						accessToken: "access-token",
						expiresAt: Math.floor(Date.now() / 1000) + 3600,
						grantedScopes: [],
					}),
				},
			}),
			1,
		);
		const labels = await w.client.messageLabel.listByMessageId(next.messageId);
		return {
			inbox: inbox.mailboxId,
			junk: junk.mailboxId,
			reported: (await w.row(reported.messageId))?.mailboxId,
			next: (await w.row(next.messageId))?.mailboxId,
			labels: await Promise.all(
				labels.map(
					async ({ labelId }) =>
						(await w.client.label.get(w.account.accountConfigId, labelId)).name,
				),
			),
		};
	};

	for (const [name, imapHost, signIn] of [
		[
			"a Google sign-in",
			"imap.gmail.com",
			{ authType: AccountAuthType.Oauth, provider: "google" },
		],
		["an app password at Gmail", "imap.gmail.com", {}],
		["an app password at Gmail's older name", "IMAP.googlemail.com", {}],
	] as const) {
		it(`stays where it is with the Spam label, with ${name}`, async () => {
			const at = await reportAndReceive(imapHost, signIn);

			assert.equal(at.reported, at.junk);
			assert.equal(at.next, at.inbox);
			assert.deepEqual(at.labels, ["Spam"]);
		});
	}

	for (const [name, imapHost, signIn] of [
		[
			"a Microsoft sign-in",
			"outlook.office365.com",
			{ authType: AccountAuthType.OauthMicrosoft },
		],
		["another mail server", "imap.example.com", {}],
	] as const) {
		it(`moves to Junk as before, with ${name}`, async () => {
			const at = await reportAndReceive(imapHost, signIn);

			assert.equal(at.reported, at.junk);
			assert.equal(at.next, at.junk);
		});
	}
});
