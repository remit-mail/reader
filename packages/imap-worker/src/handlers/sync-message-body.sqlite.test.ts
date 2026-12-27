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
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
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
	store = await openStore(async () => [
		{ provider: madeUpProvider() },
		{
			provider: madeUpProvider({
				key: "keeps-junk",
				mailServer: {
					imapHosts: ["imap.keeps-junk.test"],
					trustedAuthservIds: [],
					spamCheckKeepsOutOf: [],
				},
			}),
		},
	]);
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
		assert.deepEqual(
			await a.w.client.syncWarning.listByMailboxId(a.inbox.mailboxId),
			[],
		);
	});

	it("leaves a folder that was rebuilt while it ran as it is, and fetches on its next run", async () => {
		const a = await arrange();
		const { accountId } = a.w.account;
		const cursor = async () => {
			const { cursorState, uidValidity } = await a.w.client.mailbox.get(
				accountId,
				a.inbox.mailboxId,
			);
			return { cursorState, uidValidity };
		};
		const rebuilt = {
			cursorState: MailboxCursorState.normal,
			uidValidity: 2,
		};
		const pool = a.w.connectVia(() => {
			const scope = a.w.scope();
			return {
				...scope,
				getConnection: async () => {
					a.w.imap.renumber("INBOX", 2);
					await a.w.sync(a.inbox.mailboxId);
					await a.w.sync(a.inbox.mailboxId);
					assert.deepEqual(await cursor(), rebuilt);
					return scope.getConnection();
				},
			};
		});

		await syncMessageBody(a.event, a.w.ctx({ pool }), 1);

		assert.deepEqual(await cursor(), rebuilt);
		assert.deepEqual(bodyFetches(a), []);

		await run(a);

		assert.equal(bodyFetches(a).length, 1);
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

const arrangeFiling = async () => {
	const w = await store.world();
	const inbox = await w.folder("INBOX");
	const travel = await w.folder("Travel");
	const label = await w.client.label.create({
		accountConfigId: w.account.accountConfigId,
		name: "Friends",
	});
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
		actionLabelId: label.labelId,
	});
	// Delivered after the filter was last changed, the only mail a filter files.
	const first = await w.message(inbox, { internalDate: new Date() });
	const second = await w.message(inbox, { internalDate: new Date() });
	return {
		w,
		travel,
		label,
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

describe("a body batch whose filter rules cannot be read", () => {
	const lastAttempt = defaultImapWorkerConfig.attempts.body;

	const arrange = async () => {
		const { w, travel, label, first, second, event } = await arrangeFiling();
		const broken = async () => {
			throw new Error("the database is away");
		};
		const attempt = (
			receiveCount: number,
			overrides: Partial<World["client"]> = {},
		) =>
			syncMessageBody(
				event,
				w.ctx({ client: { ...w.client, ...overrides } }),
				receiveCount,
			);
		const stateOf = async ({ messageId }: SeededMessage) => {
			const row = await w.row(messageId);
			const labels = await w.client.messageLabel.listByMessageId(messageId);
			return {
				hasBody: row?.bodyStorageKey !== undefined,
				isFiled: row?.mailboxId === travel.mailboxId,
				isLabelled: labels.some(({ labelId }) => labelId === label.labelId),
			};
		};
		return {
			attempt,
			states: async () => [await stateOf(first), await stateOf(second)],
			// The rules themselves, and the folder that a rule files into.
			breaks: {
				rules: {
					filter: Object.create(w.client.filter, {
						listByAccountAndState: { value: broken },
					}),
				},
				folder: {
					mailbox: Object.create(w.client.mailbox, {
						resolveAccountId: { value: broken },
					}),
				},
			},
		};
	};

	const APPLIED = { hasBody: true, isFiled: true, isLabelled: true };
	const WITHOUT_RULES = { hasBody: true, isFiled: false, isLabelled: false };

	for (const read of ["rules", "folder"] as const) {
		it(`applies them on the next try, when the read of the ${read} broke`, async () => {
			const { attempt, states, breaks } = await arrange();

			await assert.rejects(attempt(1, breaks[read]), /the database is away/);
			await attempt(2);

			assert.deepEqual(await states(), [APPLIED, APPLIED]);
		});
	}

	it("stores every body without them on the last try", async () => {
		const { attempt, states, breaks } = await arrange();

		await attempt(lastAttempt, breaks.rules);

		assert.deepEqual(await states(), [WITHOUT_RULES, WITHOUT_RULES]);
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
				[mails[2].messageId, new RangeError("made up too")],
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

	const everyMail = [0, 1, 2].map((at) => ({ at, attempts: lastAttempt }));

	it("shows every mail that a storage away kept without text, until it has it", async () => {
		const { w, attempt, withText, failures } = await arrange(3);
		const storage = {
			...w.client.storage,
			storeMessageBody: async () => {
				throw new Error("storage is away");
			},
		};

		for (let count = 1; count <= lastAttempt; count++) {
			await assert.rejects(
				attempt(count, { client: { ...w.client, storage } }),
				/storage is away/,
			);
		}
		assert.deepEqual(await failures(), everyMail);

		await attempt(1);
		assert.deepEqual(await withText(), [0, 1, 2]);
		assert.deepEqual(await failures(), []);
	});

	it("shows every mail that a lost connection kept without text, and gives up on none", async () => {
		const { w, mails, attempt, withText, failures, over } = await arrange(3);

		for (let count = 1; count <= lastAttempt; count++) {
			const connection: IImapConnection = w.imap.connection();
			const { fetchMessageBodies } = connection;
			connection.fetchMessageBodies = async function* () {
				yield* fetchMessageBodies.call(connection, [mails[0].uid]);
				throw new MailConnectionError("network", "socket hang up");
			};
			await assert.rejects(
				attempt(count, over(connection)),
				/Body sync failed/,
			);
		}

		assert.deepEqual(await withText(), [0]);
		assert.deepEqual(await failures(), everyMail.slice(1));
		for (const mail of mails) assert.equal(await isBroken(w, mail), false);

		await attempt(1);
		assert.deepEqual(await withText(), [0, 1, 2]);
		assert.deepEqual(await failures(), []);
	});

	it("shows every mail when the mail server cannot be reached at all", async () => {
		const { w, attempt, failures } = await arrange(3);
		const pool = w.connectVia(() => ({
			getConnection: async () => {
				throw new MailConnectionError("network", "ECONNREFUSED");
			},
			disconnect: async () => {},
		}));

		for (let count = 1; count <= lastAttempt; count++) {
			await assert.rejects(attempt(count, { pool }), /ECONNREFUSED/);
		}

		assert.deepEqual(await failures(), everyMail);
	});

	it("clears the warning of a mail with its text when the round that stored it could not", async () => {
		const { w, mails, attempt, withText, failures, failing } = await arrange(1);
		const broken = failing(
			new Map([[mails[0].messageId, new TypeError("made up")]]),
		);
		await assert.rejects(attempt(1, broken), /made up/);
		const syncWarning = Object.create(w.client.syncWarning, {
			deleteMany: {
				value: async () => {
					throw new Error("database is away");
				},
			},
		});

		await assert.rejects(
			attempt(2, { client: { ...w.client, syncWarning } }),
			/database is away/,
		);
		assert.deepEqual(await withText(), [0]);
		assert.deepEqual(await failures(), [{ at: 0, attempts: 1 }]);

		await attempt(3);
		assert.deepEqual(await failures(), []);
	});

	it("has the folder read when a mail left it, also when another one fails", async () => {
		const { w, mails, attempt, failing } = await arrange(3);
		w.imap.expunge("INBOX", mails[1].uid);

		await assert.rejects(
			attempt(
				lastAttempt,
				failing(new Map([[mails[0].messageId, new TypeError("made up")]])),
			),
			/made up/,
		);

		await w.syncQueued();
		assert.equal(await w.row(mails[1].messageId), undefined);
		assert.ok(await w.row(mails[0].messageId));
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

	it("gets the mails after one that the mail server refuses to give, and that one once it does", async () => {
		const { w, mails, attempt, withText, failures, over } = await arrange(4);

		await assert.rejects(
			attempt(lastAttempt, over(refusing(w, mails[1].uid))),
			/Command failed/,
		);
		assert.deepEqual(await withText(), [0, 2, 3]);
		assert.deepEqual(await failures(), [{ at: 1, attempts: 1 }]);
		assert.equal(await isBroken(w, mails[1]), true);

		const storage = {
			...w.client.storage,
			deleteKeys: async () => {
				throw new Error("storage is away");
			},
		};
		await assert.rejects(
			attempt(1, { client: { ...w.client, storage } }),
			/storage is away/,
		);
		assert.equal((await failures()).length, 1);

		await attempt(2);
		assert.deepEqual(await withText(), [0, 1, 2, 3]);
		assert.deepEqual(await failures(), []);
		assert.equal(await isBroken(w, mails[1]), false);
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
		await w.client.message.delete(gone.messageId, "MayReturn");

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
			"a sign-in at a provider that empties Junk",
			"imap.example.test",
			{ authType: AccountAuthType.Oauth, provider: "example" },
		],
		["an app password there", "imap.example.test", {}],
		["an app password at its other name", "IMAP2.example.test", {}],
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
			"a sign-in at a provider that keeps Junk",
			"imap.keeps-junk.test",
			{ authType: AccountAuthType.Oauth, provider: "keeps-junk" },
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

		assert.deepEqual(
			(await listedIn(w, inbox)).map(({ messageId }) => messageId),
			[gone.messageId],
		);
		await w.syncQueued();
		assert.deepEqual(await listedIn(w, inbox), []);
	});

	it("keeps a mail that got a new UID, when the open session has only the old ones", async () => {
		const w = await store.world();
		const inbox = await w.folder("INBOX");
		const earlier = await w.message(inbox);
		const message = await w.message(inbox);
		w.imap.expunge("INBOX", earlier.uid);
		await w.client.message.delete(earlier.messageId, "MayReturn");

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
