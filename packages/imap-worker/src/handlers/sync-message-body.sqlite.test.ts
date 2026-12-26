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
	MailboxSpecialUse,
	MessageStatus,
} from "@remit/domain-enums";
import {
	encryptRefreshToken,
	type IImapConnection,
	isMessageBodySyncBroken,
	MailConnectionError,
} from "@remit/mailbox-service";
import { defaultImapWorkerConfig } from "../context.js";
import type {
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
	SyncMessageBodyEvent,
} from "../events.js";
import {
	openStore,
	type SeededMessage,
	type World,
} from "../test-helpers/test-world.js";
import { handleMessageDelete } from "./message-delete.js";
import { handleMessageMove } from "./message-move.js";
import { handlePlacementMovePush } from "./placement-move-push.js";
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
	it("throws within the budget when the connection goes before the body came, so the queue redelivers", async () => {
		const a = await arrange();
		a.w.imap.failNext.BODY = new MailConnectionError(
			"network",
			"Connection reset",
		);

		await assert.rejects(run(a), /Body sync failed/);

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

	it("holds nothing against a mail, whether the queue is away or refuses the push", async () => {
		const { w, event } = await arrangeFiling();
		const failures = () =>
			w.client.syncWarning.listByMailboxId(event.mailboxId);

		w.refuseSends(new Error("connect ECONNREFUSED 127.0.0.1:9324"));
		await assert.rejects(runBatch(w, event), /ECONNREFUSED/);
		assert.deepEqual(await failures(), []);

		w.refuseSends(undefined);
		w.queue.refuse([0]);
		await assert.rejects(runBatch(w, event, 2), /queue refused/);
		assert.deepEqual(await failures(), []);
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

const databaseError = (reason: string): Error =>
	Object.assign(new Error("Failed query", { cause: new Error(reason) }), {
		name: "DrizzleQueryError",
	});

describe("a body batch with a mail whose text cannot be handled", () => {
	const lastAttempt = defaultImapWorkerConfig.attempts.body;

	const arrange = async (size: number) => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const mails: SeededMessage[] = [];
		for (let i = 0; i < size; i++) mails.push(await w.message(inbox));
		const event = batchOf(w, inbox, mails);
		/** One mail at a time, so that nothing after a failure was already on its way. */
		const attempt = (
			receiveCount: number,
			overrides: Partial<ReturnType<World["ctx"]>> = {},
		) => {
			const ctx = w.ctx(overrides);
			return syncMessageBody(
				event,
				{ ...ctx, config: { ...ctx.config, bodyProcessConcurrency: 1 } },
				receiveCount,
			);
		};
		const withText = async () => {
			const stored: number[] = [];
			for (const [at, { messageId }] of mails.entries()) {
				if ((await w.row(messageId))?.bodyStorageKey) stored.push(at);
			}
			return stored;
		};
		const failures = async () =>
			(await w.client.syncWarning.listByMailboxId(inbox.mailboxId))
				.map(({ uid, attempts }) => ({
					at: mails.findIndex((mail) => mail.uid === uid),
					attempts,
				}))
				.sort((a, b) => a.at - b.at);
		/** The step after the parse fails for these mails. */
		const failing = (faults: ReadonlyMap<string, Error>) => {
			const message = Object.create(w.client.message, {
				setSearchText: {
					value: async (messageId: string, text: string) => {
						const fault = faults.get(messageId);
						if (fault) throw fault;
						await w.client.message.setSearchText(messageId, text);
					},
				},
			});
			return { client: { ...w.client, message } };
		};
		const over = (connection: IImapConnection) => ({
			pool: w.connectVia(() => ({
				getConnection: async () => connection,
				disconnect: async () => {},
			})),
		});
		return { w, mails, attempt, withText, failures, failing, over };
	};

	it("gives every other mail its text, shows the failed ones, and gets those on a later try", async () => {
		const { mails, attempt, withText, failures, failing } = await arrange(5);
		const broken = failing(
			new Map([
				[mails[0].messageId, new TypeError("made up")],
				[mails[2].messageId, databaseError("CHECK constraint failed: made_up")],
			]),
		);

		await assert.rejects(attempt(1, broken), /made up/);
		assert.deepEqual(await withText(), [1, 3, 4]);

		for (let count = 2; count <= lastAttempt; count++) {
			await assert.rejects(attempt(count, broken), /made up/);
		}
		assert.deepEqual(await failures(), [
			{ at: 0, attempts: lastAttempt },
			{ at: 2, attempts: lastAttempt },
		]);

		await attempt(1);
		assert.deepEqual(await withText(), [0, 1, 2, 3, 4]);
		assert.deepEqual(await failures(), []);
	});

	it("stops, and holds nothing against a mail, while the database is away", async () => {
		const { mails, attempt, withText, failures, failing } = await arrange(3);
		const away = failing(
			new Map([[mails[1].messageId, databaseError("database is locked")]]),
		);

		for (let count = 1; count <= lastAttempt; count++) {
			await assert.rejects(attempt(count, away), /Failed query/);
		}

		assert.deepEqual(await withText(), [0]);
		assert.deepEqual(await failures(), []);
	});

	it("stops, and holds nothing against a mail, while the storage is away", async () => {
		const { w, attempt, withText, failures } = await arrange(3);
		let stores = 0;
		const storage = {
			...w.client.storage,
			storeMessageBody: async () => {
				stores++;
				throw new Error("storage is away");
			},
		};

		for (let count = 1; count <= lastAttempt; count++) {
			await assert.rejects(
				attempt(count, { client: { ...w.client, storage } }),
				/storage is away/,
			);
		}

		assert.equal(stores, lastAttempt);
		assert.deepEqual(await withText(), []);
		assert.deepEqual(await failures(), []);
	});

	it("tries again, and holds nothing against a mail, when the connection keeps going", async () => {
		const { w, mails, attempt, withText, failures, over } = await arrange(3);

		for (let count = 1; count <= lastAttempt; count++) {
			const connection: IImapConnection = w.imap.connection();
			const { fetchMessageBodies } = connection;
			connection.fetchMessageBodies = async function* (uids) {
				if (count === 1) {
					yield* fetchMessageBodies.call(connection, [mails[0].uid]);
				}
				assert.ok(uids.length > 0);
				throw new MailConnectionError("network", "socket hang up");
			};
			await assert.rejects(
				attempt(count, over(connection)),
				/Body sync failed/,
			);
		}

		assert.deepEqual(await withText(), [0]);
		assert.deepEqual(await failures(), []);
		for (const mail of mails) assert.equal(await isBroken(w, mail), false);

		await attempt(1);
		assert.deepEqual(await withText(), [0, 1, 2]);
	});

	/** Ends a FETCH at the mail it will not give, as a server does. */
	const refusing = (w: World, refused: number): IImapConnection => {
		const connection: IImapConnection = w.imap.connection();
		const { fetchMessageBodies, openMessageBody } = connection;
		connection.fetchMessageBodies = async function* (uids) {
			const at = uids.indexOf(refused);
			yield* fetchMessageBodies.call(
				connection,
				at < 0 ? uids : uids.slice(0, at),
			);
			if (at >= 0) throw new Error("Command failed");
		};
		connection.openMessageBody = async (uid) => {
			if (uid === refused) throw new Error("Command failed");
			return openMessageBody(uid);
		};
		return connection;
	};

	it("gets the mails after one that the mail server refuses to give", async () => {
		const { w, mails, attempt, withText, failures, over } = await arrange(4);

		await assert.rejects(
			attempt(1, over(refusing(w, mails[1].uid))),
			/Command failed/,
		);

		assert.deepEqual(await withText(), [0, 2, 3]);
		assert.deepEqual(await failures(), [{ at: 1, attempts: 1 }]);
	});

	it("holds nothing against a mail when the server refuses everything", async () => {
		const { w, mails, attempt, withText, failures, over } = await arrange(3);
		const connection = refusing(w, mails[0].uid);
		connection.fetchMessages = async () => {
			throw new Error("Too many requests");
		};

		await assert.rejects(attempt(1, over(connection)), /Too many requests/);

		assert.deepEqual(await withText(), []);
		assert.deepEqual(await failures(), []);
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

/** The last attempt, with `meanwhile` between the read of its rows and its FETCH. */
const runLastAttempt = (
	w: World,
	event: SyncMessageBodyEvent,
	meanwhile: () => Promise<void>,
	connection: IImapConnection = w.imap.connection(),
) => {
	const fetchBodies = connection.fetchMessageBodies.bind(connection);
	connection.fetchMessageBodies = async function* (uids) {
		await meanwhile();
		yield* fetchBodies(uids);
	};
	const scope = () => ({
		getConnection: async () => connection,
		disconnect: async () => {},
	});
	return syncMessageBody(
		event,
		w.ctx({ pool: w.connectVia(scope) }),
		defaultImapWorkerConfig.attempts.body,
	);
};

const queuedOf = <T>(w: World, type: string): T => {
	const event = w.queued().find((body) => body.type === type);
	assert.ok(event, `a ${type} was enqueued`);
	return event as T;
};

const personMoves = async (
	w: World,
	message: SeededMessage,
	from: MailboxItem,
	to: MailboxItem,
): Promise<MessageMoveEvent> => {
	await w.client.messageMove.moveMessage(
		w.account.accountConfigId,
		message.messageId,
		to.mailboxId,
		w.account.accountId,
		from.mailboxId,
	);
	return queuedOf<MessageMoveEvent>(w, "MESSAGE_MOVE");
};

const listedIn = async (w: World, folder: MailboxItem) =>
	(await w.client.message.listAllByMailbox(folder.mailboxId)).map(
		({ messageId, uid, status }) => ({ messageId, uid, status }),
	);

const isBroken = (w: World, message: SeededMessage) =>
	isMessageBodySyncBroken(
		w.client.storage,
		w.account.accountConfigId,
		w.account.accountId,
		message.messageId,
	);

describe("a body batch on its last attempt while something else changes the mail's place", () => {
	const arrangeMove = async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const travel = await w.folder("Travel");
		const message = await w.message(inbox);
		return { w, inbox, travel, message, event: batchOf(w, inbox, [message]) };
	};

	it("keeps a mail that the person moved, in a folder whose sync has passed it", async () => {
		const { w, inbox, travel, message, event } = await arrangeMove();

		await runLastAttempt(w, event, async () => {
			const move = await personMoves(w, message, inbox, travel);
			await handleMessageMove(move, w.ctx(), 1);
			await w.sync(travel.mailboxId);
		});

		const [uid] = w.imap.uids("Travel", message.messageIdHeader);
		assert.deepEqual(await listedIn(w, travel), [
			{ messageId: message.messageId, uid, status: MessageStatus.active },
		]);
		assert.equal(await isBroken(w, message), false);
	});

	it("keeps a mail that a filter moved, in a folder whose sync has passed it", async () => {
		const { w, travel, first: message, event } = await arrangeFiling();

		await runLastAttempt(w, event, async () => {
			await runBatch(w, event);
			const push = w
				.queued()
				.filter((body) => body.type === "PLACEMENT_MOVE_PUSH");
			for (const body of push) {
				await handlePlacementMovePush(
					body as unknown as PlacementMovePushEvent,
					w.ctx(),
					1,
				);
			}
			await w.sync(travel.mailboxId);
		});

		const listed = await listedIn(w, travel);
		assert.equal(listed.length, 2);
		assert.deepEqual(
			listed.map(({ uid }) => uid).sort(),
			w.imap.uids("Travel").sort(),
		);
		assert.equal(await isBroken(w, message), false);
	});

	it("leaves a mail that has moved on the server to the move that still waits", async () => {
		const { w, inbox, travel, message, event } = await arrangeMove();

		await runLastAttempt(w, event, async () => {
			await personMoves(w, message, inbox, travel);
			const connection = w.imap.connection();
			await connection.openBox("INBOX", false);
			await connection.moveMessages([message.uid], "Travel");
		});
		await handleMessageMove(
			queuedOf<MessageMoveEvent>(w, "MESSAGE_MOVE"),
			w.ctx(),
			2,
		);

		const [uid] = w.imap.uids("Travel", message.messageIdHeader);
		assert.deepEqual(await listedIn(w, travel), [
			{ messageId: message.messageId, uid, status: MessageStatus.active },
		]);
	});

	it("still settles the other mails when one was erased", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		await w.folder("Trash", { specialUse: MailboxSpecialUse.Trash });
		const erased = await w.message(inbox);
		const gone = await w.message(inbox);

		await runLastAttempt(w, batchOf(w, inbox, [erased, gone]), async () => {
			await w.client.messageMove.deleteMessage(
				w.account.accountConfigId,
				erased.messageId,
				w.account.accountId,
				{ permanent: true },
			);
			await handleMessageDelete(
				queuedOf<MessageDeleteEvent>(w, "MESSAGE_DELETE"),
				w.ctx(),
				1,
			);
			w.imap.expunge("INBOX", gone.uid);
		});

		assert.deepEqual(await listedIn(w, inbox), []);
	});

	it("keeps a mail that got a new UID, when the open session has only the old ones", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const earlier = await w.message(inbox);
		const message = await w.message(inbox);
		w.imap.expunge("INBOX", earlier.uid);
		await w.client.message.delete(earlier.messageId);

		// As the imapflow adapter: an open folder is not selected again unasked.
		const connection: IImapConnection = w.imap.connection();
		const { openBox, search, fetchMessages } = connection;
		let selected: Awaited<ReturnType<typeof openBox>> | undefined;
		const isCurrent = () =>
			selected?.uidvalidity === w.imap.uidValidityOf("INBOX");
		connection.openBox = async (path, readOnly, reselect) => {
			if (!selected || reselect) selected = await openBox(path, readOnly);
			return selected;
		};
		connection.search = async (criteria) =>
			isCurrent() ? search(criteria) : [];
		connection.fetchMessages = async (uids) =>
			isCurrent() ? fetchMessages(uids) : [];
		connection.fetchMessageBodies = async function* () {};

		await runLastAttempt(
			w,
			batchOf(w, inbox, [message]),
			async () => {
				w.imap.renumber("INBOX", 2);
				await w.sync(inbox.mailboxId);
				await w.sync(inbox.mailboxId);
			},
			connection,
		);

		const [uid] = w.imap.uids("INBOX", message.messageIdHeader);
		assert.notEqual(uid, message.uid);
		assert.deepEqual(await listedIn(w, inbox), [
			{ messageId: message.messageId, uid, status: MessageStatus.active },
		]);
	});
});
