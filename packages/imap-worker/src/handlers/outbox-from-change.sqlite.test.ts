/**
 * A person who picks another From account on a saved message sends from that
 * account: the login, the From, the files and the copy in Sent.
 *
 * From the save the composer makes to the copy in Sent, over SQLite: the API's
 * own operations, the real send worker with a mail server that records the login
 * and the mail, and the real filing on one mail server per account.
 */

import assert from "node:assert/strict";
import net from "node:net";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	it,
	type TestContext,
} from "node:test";
import { setTimeout } from "node:timers/promises";
import { inspect } from "node:util";
import {
	createOutboxMessageFor,
	getOutboxMessageFor,
	sendOutboxMessageFor,
	updateOutboxMessageFor,
} from "@remit/backend/outbox-operations";
import type { OutboxMessageItem } from "@remit/data-ports";
import { answerOf, ConflictError } from "@remit/data-ports/errors";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { MailboxSpecialUse, OutboxMessageStatus } from "@remit/domain-enums";
import {
	createSqliteCascadeDeleter,
	sqliteDatabasePathsFromEnv,
} from "@remit/drizzle-service";
import {
	type FakeSmtp,
	type FakeSmtpOptions,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { buildDataPortsFromEnv } from "@remit/smtp-worker/data-ports";
import {
	handleSendMessage,
	type SendMessageContext,
	type SendMessageEvent,
} from "@remit/smtp-worker/process";
import type { AppendSentMessageEvent } from "../events.js";
import { buildAttachmentSweep } from "../scheduler/attachment-sweep.js";
import { openStore, type World } from "../test-helpers/test-world.js";
import { handleAppendSentMessage } from "./append-sent-message.js";

const FILE = Buffer.from("q1,q2\n1,2\n");
const API_CONFIG = {
	publicOrigin: "https://reader.test",
	contentDeliveryDomain: "https://content.test",
	auth: { mode: "GatewayAuthorizer" },
} as never;

let store: Awaited<ReturnType<typeof openStore>>;
let smtp: FakeSmtp;
let filing: RecordingQueue;
let worker: SendMessageContext;
let first: World;
let second: World;
let runs = 0;
let whileSending: () => Promise<unknown>;

const openAccount = async (
	accountConfigId: string,
	email: string,
): Promise<World> => {
	const world = await store.world(accountConfigId);
	await world.folder("Sent", { specialUse: MailboxSpecialUse.Sent });
	const account = await world.client.account.update(world.account.accountId, {
		email,
		username: email,
		smtpEnabled: true,
		smtpHost: "smtp.example.invalid",
		smtpPort: 587,
		smtpTls: false,
	});
	return { ...world, account };
};

before(async () => {
	store = await openStore();
});

after(() => store.close());

beforeEach(async () => {
	runs += 1;
	whileSending = async () => {};
	smtp = await startFakeSmtp();
	filing = recordingQueue();
	first = await openAccount(`cfg-${runs}`, "person@first.example");
	second = await openAccount(`cfg-${runs}`, "person@second.example");
	worker = {
		ports: await buildDataPortsFromEnv(),
		secrets: first.client.secrets,
		storage: first.client.storage,
		messageManagement: filing,
		tokenService: {
			getAccessToken: () => Promise.reject(new Error("no OAuth account here")),
		},
		providers: async () => [],
		getSocket: (_request, callback) => {
			void whileSending().then(() => {
				const connection = net.connect(smtp.port, "127.0.0.1", () =>
					callback(null, { connection }),
				);
			});
		},
		maxAttempts: 3,
		turns: new Map(),
		recordSmtpFailure: () => {},
	};
});

afterEach(() => smtp.close());

/** The person reads the file's name, and a log its id. */
const refusedFor = (filename: string, answer: RegExp) => (error: unknown) => {
	assert.ok(error instanceof ConflictError);
	assert.match(answerOf(error), answer);
	assert.ok(!inspect(error).includes(filename));
	return true;
};

const attach = async (
	outboxMessageId: string,
	filename: string,
): Promise<string> => {
	const draft = { ...first.account, outboxMessageId };
	const stored = await first.client.outboxAttachment.storeInline({
		...draft,
		filename,
		contentType: "text/csv",
		content: FILE,
	});
	if (stored.outcome !== "Minted") throw new Error("the file was refused");
	const { outboxAttachmentId } = stored.reservation;
	await first.client.outboxAttachment.complete({
		...draft,
		outboxAttachmentId,
	});
	return outboxAttachmentId;
};

const create = (draftKey?: string) =>
	createOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		{
			accountId: first.account.accountId,
			toAddresses: ["friend@example.com"],
			subject: "Quarterly numbers",
			textBody: "See you Thursday.",
			draftKey,
		},
	);

/** A draft with one file, saved on the first account. */
const savedDraft = async (draftKey?: string): Promise<OutboxMessageItem> => {
	const { outboxMessageId } = await create(draftKey);
	await attach(outboxMessageId, "numbers.csv");
	return row(outboxMessageId);
};

const row = (outboxMessageId: string) =>
	first.client.outboxMessage.get(
		first.account.accountConfigId,
		outboxMessageId,
	);

/** The save the composer makes, naming the account on the screen. */
const saveFrom = (
	outboxMessageId: string,
	accountId: string | undefined,
	attachmentIds?: string[],
) =>
	updateOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		outboxMessageId,
		{ accountId, attachmentIds, subject: "Quarterly numbers" },
	);

const send = (outboxMessageId: string) =>
	sendOutboxMessageFor(
		first.client,
		API_CONFIG,
		first.account.accountConfigId,
		outboxMessageId,
	);

const ordered = () =>
	first
		.queued()
		.filter(
			(body) => body.type === "SEND_MESSAGE",
		) as unknown as SendMessageEvent[];

const deliver = async (): Promise<void> => {
	for (const event of ordered()) await handleSendMessage(event, worker, 1);
};

/** A send the first account reported as failed, with its job still on the way. */
const jobLeftBehind = async (
	outboxMessageId: string,
): Promise<SendMessageEvent> => {
	first.refuseSends(new Error("the answer of the queue was lost"));
	await assert.rejects(send(outboxMessageId));
	first.refuseSends(undefined);
	const [job] = ordered();
	assert.ok(job);
	first.queue.sent.length = 0;
	return job;
};

const purge = async (world: World, outboxMessageIds: string[]) => {
	const cascadeDelete = await createSqliteCascadeDeleter(
		sqliteDatabasePathsFromEnv(),
	);
	await cascadeDelete(
		outboxMessageIds.map((outboxMessageId) => ({
			entityType: "OutboxMessage",
			key: { outboxMessageId },
		})),
		world.log,
	);
	await world.client.storage.deletePrefix(
		`accounts/${world.account.accountConfigId}/${world.account.accountId}/`,
	);
};

/** Runs `then` right after each file reaches the place of the new id. */
const afterEachCopy = (t: TestContext, then: () => Promise<unknown>): void => {
	const { storage } = first.client;
	const store = storage.storeOutboxAttachment;
	t.mock.method(storage, "storeOutboxAttachment", async (input: never) => {
		const stored = await store(input);
		await then();
		return stored;
	});
};

const assertUntouched = async (draft: OutboxMessageItem, files: number) => {
	const { accountId, fromAddress, messageIdValue } = await row(
		draft.outboxMessageId,
	);
	assert.deepEqual(
		{ accountId, fromAddress, messageIdValue },
		{
			accountId: draft.accountId,
			fromAddress: draft.fromAddress,
			messageIdValue: draft.messageIdValue,
		},
	);
	const held = await first.client.outboxAttachment.contentsFor(
		draft.accountConfigId,
		draft.accountId,
		draft.outboxMessageId,
	);
	assert.equal(held.length, files);
};

const file = async (): Promise<void> => {
	for (const { body } of filing.sent) {
		const event = body as unknown as AppendSentMessageEvent;
		const world = event.accountId === first.account.accountId ? first : second;
		await handleAppendSentMessage(event, world.ctx(), 1);
	}
};

const logins = () =>
	smtp.authCommands.map(
		(command) =>
			Buffer.from(command.split(" ")[2] ?? "", "base64")
				.toString()
				.split("\0")[1],
	);

/** What the server recorded is pieces of data; a lone dot ends each mail. */
const mails = () => smtp.received.join("").split("\r\n.\r\n").slice(0, -1);

const headerOf = (raw: string, name: string) =>
	new RegExp(`^${name}: (.*)$`, "m").exec(raw)?.[1]?.trim();

const filesIn = (raw: string) => ({
	name: /filename=(\S+)/.exec(raw)?.[1],
	carried: raw.includes(FILE.toString("base64")),
});

const assertSentFromSecond = async (outboxMessageId: string): Promise<void> => {
	assert.deepEqual(logins(), [second.account.email]);
	const [mail = "", ...more] = mails();
	assert.deepEqual(more, []);
	const copies = second.imap.messages("Sent");
	assert.equal(copies.length, 1);
	assert.deepEqual(first.imap.messages("Sent"), []);
	for (const raw of [mail, copies[0]?.raw.toString("utf8") ?? ""]) {
		assert.equal(headerOf(raw, "From"), second.account.email);
		assert.match(headerOf(raw, "Message-ID") ?? "", /@second\.example>$/);
		assert.deepEqual(filesIn(raw), { name: "numbers.csv", carried: true });
	}
	await assert.rejects(row(outboxMessageId), /not found/);
};

describe("a saved message whose From is changed", () => {
	it("goes out from that account, with its file and its copy in Sent", async () => {
		const draft = await savedDraft();

		const saved = await saveFrom(
			draft.outboxMessageId,
			second.account.accountId,
		);
		assert.notEqual(saved.outboxMessageId, draft.outboxMessageId);
		assert.equal(saved.accountId, second.account.accountId);
		assert.equal(saved.fromAddress, second.account.email);
		assert.equal(saved.attachments.length, 1);

		await send(saved.outboxMessageId);
		await deliver();
		await file();

		await assertSentFromSecond(saved.outboxMessageId);
	});

	it("is not reachable under its old id", async () => {
		const { outboxMessageId } = await savedDraft();
		const saved = await saveFrom(outboxMessageId, second.account.accountId);

		assert.equal(
			saved.link,
			`https://reader.test/mail/outbox/draft/${saved.outboxMessageId}`,
		);
		await assert.rejects(saveFrom(outboxMessageId, undefined), {
			statusCode: 404,
		});
		await assert.rejects(send(outboxMessageId), { statusCode: 404 });
		assert.deepEqual(ordered(), []);
		await handleSendMessage(
			{
				type: "SEND_MESSAGE",
				eventId: "late",
				timestamp: 0,
				accountId: first.account.accountId,
				outboxMessageId,
			},
			worker,
			1,
		);
		assert.deepEqual(smtp.received, []);

		await send(saved.outboxMessageId);
		await deliver();
		await file();
		await assertSentFromSecond(saved.outboxMessageId);
	});

	it("drops a file that the same save removes, also one that lost its bytes", async () => {
		const { outboxMessageId, accountConfigId, accountId } = await savedDraft();
		const [kept] = await first.client.outboxAttachment.listFor(
			accountConfigId,
			outboxMessageId,
		);
		assert.ok(kept);
		const lost = await attach(outboxMessageId, "lost.csv");
		await first.client.storage.deleteOutboxAttachment(
			accountConfigId,
			accountId,
			outboxMessageId,
			lost,
		);
		await assert.rejects(
			saveFrom(outboxMessageId, second.account.accountId),
			refusedFor("lost.csv", /"lost.csv" is no longer stored/),
		);

		const saved = await saveFrom(outboxMessageId, second.account.accountId, [
			kept.outboxAttachmentId,
		]);

		assert.deepEqual(
			saved.attachments.map((item) => item.filename),
			["numbers.csv"],
		);
	});
});

describe("a late repeat of the create that made a draft", () => {
	const DRAFT_KEY = "key-of-this-draft";

	const assertGone = async (listed: string[]) => {
		await assert.rejects(create(DRAFT_KEY), {
			statusCode: 409,
			publicApiError: { code: "draft_gone" },
		});
		const { items } = await first.client.outboxMessage.listByAccounts([
			first.account.accountId,
			second.account.accountId,
		]);
		assert.deepEqual(
			items.map((item) => item.outboxMessageId),
			listed,
		);
	};

	it("does not bring it back under its old id after a new From, or once it was sent", async () => {
		const draft = await savedDraft(DRAFT_KEY);
		const saved = await saveFrom(
			draft.outboxMessageId,
			second.account.accountId,
		);
		await assertGone([saved.outboxMessageId]);

		await send(saved.outboxMessageId);
		await deliver();
		await file();
		await assertGone([]);
		await assertSentFromSecond(saved.outboxMessageId);
	});

	it("sends nothing at any moment of its send", async () => {
		const { outboxMessageId } = await savedDraft(DRAFT_KEY);

		await send(outboxMessageId);
		assert.equal((await create(DRAFT_KEY)).status, OutboxMessageStatus.queued);
		await deliver();
		assert.equal((await create(DRAFT_KEY)).status, OutboxMessageStatus.sent);
		assert.equal(ordered().length, 1);
		await file();

		await assertGone([]);
		assert.equal(mails().length, 1);
	});
});

describe("a message that was handed to a send before", () => {
	const refused = {
		statusCode: 409,
		message: /may already have arrived from the account it was sent with/,
	};
	const changeFrom = (draft: OutboxMessageItem) =>
		saveFrom(draft.outboxMessageId, second.account.accountId);

	/** Whether this send is refused or goes out, only one mail may arrive. */
	const pressSendAgain = async (draft: OutboxMessageItem) => {
		await send(draft.outboxMessageId).catch((error: unknown) => {
			assert.equal((error as { statusCode?: number }).statusCode, 409);
		});
		await deliver();
	};

	const answering = async (options: FakeSmtpOptions) => {
		smtp.close();
		smtp = await startFakeSmtp(options);
	};

	/** Sends it until the queue gives up, on a server that ends it this way. */
	const sendOn = async (
		draft: OutboxMessageItem,
		arrange: () => Promise<unknown>,
	) => {
		const working = worker;
		worker = { ...working };
		await arrange();
		first.queue.sent.length = 0;
		await send(draft.outboxMessageId);
		for (const count of [1, 2, 3])
			for (const job of ordered())
				await handleSendMessage(job, worker, count).catch(() => {});
		first.queue.sent.length = 0;
		worker = working;
		await first.client.account.update(first.account.accountId, {
			smtpEnabled: true,
		});
		await answering({});
	};

	const { failed, blocked } = OutboxMessageStatus;
	const withoutArriving: Record<
		string,
		[OutboxMessageItem["status"], () => Promise<unknown>]
	> = {
		"is refused by the mail server": [
			failed,
			() => answering({ dataFinalResponse: "550 5.7.1 Refused\r\n" }),
		],
		"is put off until it gives up": [
			failed,
			() => answering({ dataFinalResponse: "451 4.3.0 Try later\r\n" }),
		],
		"gets no login": [
			failed,
			() => answering({ authResponse: "454 4.7.0 Try later\r\n" }),
		],
		"finds no connection": [
			failed,
			async () => {
				worker.getSocket = (_request, callback) =>
					callback(new Error("no connection"), undefined as never);
			},
		],
		"finds sending turned off": [
			blocked,
			() =>
				first.client.account.update(first.account.accountId, {
					smtpEnabled: false,
				}),
		],
		"misses a file": [
			failed,
			async () => {
				worker.storage = Object.assign(Object.create(worker.storage), {
					retrieveOutboxAttachment: async () => null,
				});
			},
		],
	};
	const response = (draft: OutboxMessageItem) =>
		getOutboxMessageFor(
			first.client,
			API_CONFIG,
			first.account.accountConfigId,
			draft.outboxMessageId,
		);

	for (const [ending, [status, arrange]] of Object.entries(withoutArriving)) {
		it(`goes out from the other account when the send ${ending}`, async () => {
			for (const isEdited of [false, true]) {
				const draft = await savedDraft();
				await sendOn(draft, arrange);
				assert.equal((await row(draft.outboxMessageId)).status, status);
				assert.equal((await response(draft)).mayHaveArrived, false);
				if (isEdited) await saveFrom(draft.outboxMessageId, undefined);

				const saved = await changeFrom(draft);
				assert.equal(saved.lastError, undefined);
				await send(saved.outboxMessageId);
				await deliver();
				first.queue.sent.length = 0;

				assert.deepEqual(logins(), [second.account.email]);
				assert.equal(mails().length, 1);
				await answering({});
			}
		});

		it(`keeps its From when it may have arrived and the next send ${ending}`, async () => {
			const draft = await savedDraft();
			await sendOn(draft, () => answering({ dropAfterData: true }));
			assert.equal(
				(await row(draft.outboxMessageId)).status,
				OutboxMessageStatus.unfiled,
			);
			await assert.rejects(changeFrom(draft), refused);

			await sendOn(draft, arrange);
			const { mayHaveArrived, lastError, ...sentAgain } = await response(draft);
			assert.equal(sentAgain.status, status);
			assert.equal(mayHaveArrived, true);
			assert.match(String(lastError), /^An earlier attempt may have delivered/);
			await assert.rejects(changeFrom(draft), refused);
			await saveFrom(draft.outboxMessageId, undefined);
			assert.equal((await response(draft)).mayHaveArrived, true);
			await assert.rejects(changeFrom(draft), refused);
			await assertUntouched(draft, 1);
		});
	}

	it("goes out once from the other account when the queue did not answer and kept its job", async () => {
		const draft = await savedDraft();
		const job = await jobLeftBehind(draft.outboxMessageId);

		const saved = await changeFrom(draft);

		await handleSendMessage(job, worker, 1);
		await send(saved.outboxMessageId);
		await deliver();
		await handleSendMessage(job, worker, 2);
		assert.deepEqual(logins(), [second.account.email]);
		assert.equal(mails().length, 1);
	});

	it("sends once when a slow send ends after its second delivery gave up", async () => {
		const draft = await savedDraft();
		await send(draft.outboxMessageId);
		const [job] = ordered();
		assert.ok(job);
		first.queue.sent.length = 0;
		const withoutConnection: SendMessageContext = {
			...worker,
			getSocket: (_request, callback) =>
				callback(new Error("no connection"), undefined as never),
		};
		whileSending = async () => {
			// It gives up at once, or waits for its turn after the slow one.
			await Promise.race([
				handleSendMessage(job, withoutConnection, 3),
				setTimeout(100),
			]);
			await assert.rejects(
				saveFrom(draft.outboxMessageId, second.account.accountId),
				{ statusCode: 409 },
			);
		};

		await handleSendMessage(job, worker, 1);
		await pressSendAgain(draft);

		assert.deepEqual(logins(), [first.account.email]);
		assert.equal(mails().length, 1);
	});

	it("keeps its From when the send starts and fails during the copy", async (t) => {
		const draft = await savedDraft();
		afterEachCopy(t, async () => {
			await jobLeftBehind(draft.outboxMessageId);
			await saveFrom(draft.outboxMessageId, undefined);
		});

		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			{ statusCode: 409, message: /somewhere else at the same moment/ },
		);

		await assertUntouched(draft, 1);
	});
});

describe("a send that waits while the first account is removed", () => {
	const removeFirst = async () => {
		const { items } = await first.client.outboxMessage.listByAccount(
			first.account.accountId,
		);
		await first.client.account.update(first.account.accountId, {
			deletedAt: 1,
		});
		await purge(
			first,
			items.map((item) => item.outboxMessageId),
		);
	};

	const waitingOnSecond = async (): Promise<string> => {
		const { outboxMessageId } = await savedDraft();
		const saved = await saveFrom(outboxMessageId, second.account.accountId);
		await send(saved.outboxMessageId);
		await assert.rejects(
			saveFrom(saved.outboxMessageId, first.account.accountId),
			{ statusCode: 409 },
		);
		await removeFirst();
		return saved.outboxMessageId;
	};

	it("goes out once from the second, however often its job is delivered", async () => {
		const outboxMessageId = await waitingOnSecond();

		await Promise.allSettled([deliver(), deliver()]);
		await deliver();
		await file();
		await deliver();

		await assertSentFromSecond(outboxMessageId);
	});

	it("is not sent again when the worker stopped before it stored the result", async (t) => {
		const outboxMessageId = await waitingOnSecond();
		const { outboxMessage } = worker.ports;
		t.mock.method(outboxMessage, "updateIfClaimed", () =>
			Promise.reject(new Error("the worker stopped")),
		);
		await assert.rejects(deliver(), /the worker stopped/);
		t.mock.restoreAll();

		await deliver();
		await deliver();

		assert.equal(
			(await row(outboxMessageId)).status,
			OutboxMessageStatus.unfiled,
		);
		assert.deepEqual(logins(), [second.account.email]);
		assert.equal(mails().length, 1);
	});

	it("does not go out from the second when From was changed too late", async () => {
		const draft = await savedDraft();
		await send(draft.outboxMessageId);
		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			{ statusCode: 409 },
		);
		await removeFirst();

		await deliver();

		assert.deepEqual(mails(), []);
	});
});

describe("what happens to the files while From changes", () => {
	it("a copy that stops halfway leaves them, also when the second account is removed", async (t) => {
		const draft = await savedDraft();
		await attach(draft.outboxMessageId, "more.csv");
		afterEachCopy(t, () => Promise.reject(new Error("storage is down")));

		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			/storage is down/,
		);
		t.mock.restoreAll();
		await purge(second, []);

		await assertUntouched(draft, 2);
		await send(draft.outboxMessageId);
		await deliver();
		assert.deepEqual(logins(), [first.account.email]);
		assert.equal(mails().length, 1);
	});

	it("a file that is added during the copy refuses the change", async (t) => {
		const draft = await savedDraft();
		afterEachCopy(t, async () => {
			t.mock.restoreAll();
			await attach(draft.outboxMessageId, "late.csv");
		});

		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			{ statusCode: 409 },
		);

		await assertUntouched(draft, 2);
	});

	it("a send that is pressed during the copy wins, with its file", async (t) => {
		const draft = await savedDraft();
		afterEachCopy(t, () => send(draft.outboxMessageId));

		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			{ statusCode: 409 },
		);

		await assertUntouched(draft, 1);
		await deliver();
		assert.deepEqual(logins(), [first.account.email]);
		assert.equal(mails().length, 1);
	});

	it("a file that is still uploading refuses the change", async () => {
		const draft = await savedDraft();
		await first.client.outboxAttachment.mint({
			accountConfigId: draft.accountConfigId,
			outboxMessageId: draft.outboxMessageId,
			filename: "slow.csv",
			contentType: "text/csv",
			sizeBytes: 5,
		});

		await assert.rejects(
			saveFrom(draft.outboxMessageId, second.account.accountId),
			refusedFor("slow.csv", /"slow.csv" has not finished uploading/),
		);
	});

	it("the sweep leaves the copies alone, before and after the change", async (t) => {
		const sweep = () =>
			Promise.all(
				[first, second].map((world) =>
					buildAttachmentSweep(world.client, world.log)(world.account),
				),
			);
		const { outboxMessageId } = await savedDraft();
		afterEachCopy(t, sweep);
		const saved = await saveFrom(outboxMessageId, second.account.accountId);
		t.mock.restoreAll();
		await sweep();

		await send(saved.outboxMessageId);
		await deliver();
		await file();
		await assertSentFromSecond(saved.outboxMessageId);

		await sweep();
		for (const [{ account, client }, id] of [
			[first, outboxMessageId],
			[second, saved.outboxMessageId],
		] as const) {
			assert.deepEqual(
				await client.storage.listOutboxAttachments(
					account.accountConfigId,
					account.accountId,
					id,
				),
				[],
			);
		}
	});

	it("removing the first account, begun before the change, takes nothing along", async () => {
		const { outboxMessageId } = await savedDraft();
		const listed = await first.client.outboxMessage.listByAccount(
			first.account.accountId,
		);
		const saved = await saveFrom(outboxMessageId, second.account.accountId);
		await purge(
			first,
			listed.items.map((item) => item.outboxMessageId),
		);

		await send(saved.outboxMessageId);
		await deliver();
		await file();

		await assertSentFromSecond(saved.outboxMessageId);
	});

	it("keeps its file when the first account and all its rows are removed", async () => {
		const { outboxMessageId } = await savedDraft();
		const saved = await saveFrom(outboxMessageId, second.account.accountId);
		await send(saved.outboxMessageId);
		await purge(first, []);
		const cascadeDelete = await createSqliteCascadeDeleter(
			sqliteDatabasePathsFromEnv(),
		);
		await cascadeDelete(
			[{ entityType: "Account", key: { accountId: first.account.accountId } }],
			first.log,
		);
		await deliver();
		await file();
		await assertSentFromSecond(saved.outboxMessageId);
	});
});

describe("a From change that is refused", () => {
	const refused = async (
		draft: OutboxMessageItem,
		accountId: string,
		statusCode: number,
		message = /./,
	): Promise<void> => {
		await assert.rejects(saveFrom(draft.outboxMessageId, accountId), {
			statusCode,
			message,
		});
		await assertUntouched(draft, draft.subject ? 1 : 0);
	};

	it("names an account of somebody else", async () => {
		const stranger = await openAccount(`other-${runs}`, "x@other.example");
		await refused(await savedDraft(), stranger.account.accountId, 403);
	});

	it("names an account that is being removed", async () => {
		await second.client.account.update(second.account.accountId, {
			deletedAt: 1,
		});
		await refused(await savedDraft(), second.account.accountId, 404);
	});

	for (const status of [
		OutboxMessageStatus.queued,
		OutboxMessageStatus.sending,
		OutboxMessageStatus.sent,
	]) {
		it(`comes in while the message is ${status}`, async () => {
			const draft = await savedDraft();
			await first.client.outboxMessage.update(
				draft.accountConfigId,
				draft.outboxMessageId,
				{ status },
			);
			await refused(draft, second.account.accountId, 409);
		});
	}

	it("is on a calendar message, whose text names the first account", async () => {
		const [invitation] = await first.client.outboxQueue.storeScheduled([
			{
				message: {
					accountId: first.account.accountId,
					accountConfigId: first.account.accountConfigId,
					fromAddress: first.account.email,
					toAddresses: ["friend@example.com"],
				},
				part: {
					calendarObjectId: `cal-${runs}`,
					recipient: "friend@example.com",
					method: "REQUEST",
					sequence: 0,
					icalData: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
				} as never,
			},
		]);
		await refused(
			invitation,
			second.account.accountId,
			409,
			/calendar message/,
		);
		await saveFrom(invitation.outboxMessageId, first.account.accountId);
	});
});
