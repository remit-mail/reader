import assert from "node:assert/strict";
import net from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { providerPlugins } from "@remit/backend/provider-plugins";
import type { OutboxMessageItem } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	ConnectionState,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	applyMigration,
	createShippedSqliteDb,
	savedAccount,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import {
	providersFromSettings,
	RefreshTokenError,
} from "@remit/mail-oauth-service";
import {
	OutboxAttachmentService,
	OutboxQueueService,
	type SendMessageEvent,
} from "@remit/mailbox-service";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import {
	type FakeSmtpOptions,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { createMockStorageService } from "@remit/storage-service";
import {
	handleDeadSendMessage,
	handleSendMessage,
	type SendMessageContext,
} from "./send-message.js";

const ACCOUNT_CONFIG_ID = "cfg-1";

const sealed = (plaintext: string) => ({
	encryptedDek: Buffer.from("dek"),
	encryptedData: Buffer.from(plaintext),
	iv: Buffer.from("iv"),
	authTag: Buffer.from("tag"),
});

/** The person's request and the send worker, on one database and one queue. */
const openWorld = async () => {
	const store = createShippedSqliteDb();
	const repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const smtpAnswers: FakeSmtpOptions = {};
	const smtp = await startFakeSmtp(smtpAnswers);
	const storage = createMockStorageService();
	const jobs: SendMessageEvent[] = [];
	const ctx: SendMessageContext = {
		ports: repos,
		secrets: {
			encrypt: async (plaintext) => sealed(plaintext),
			decrypt: async (payload) => payload.encryptedData.toString(),
		},
		storage,
		messageManagement: recordingQueue(),
		tokenService: {
			getAccessToken: () => Promise.reject(new Error("no OAuth here")),
		},
		providers: async () => [],
		getSocket: (_request, callback) => {
			callback(null, { connection: net.connect(smtp.port, "127.0.0.1") });
		},
		maxAttempts: 3,
		turns: new Map(),
		recordSmtpFailure: () => {},
	};
	await ensureAccountConfig(repos.accountConfig, ACCOUNT_CONFIG_ID);
	const account = await repos.account.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		username: "alice@example.com",
		email: "alice@example.com",
		passwordHash: JSON.stringify(
			serializeEncryptedPayload(sealed("smtp-password")),
		),
		imapHost: "imap.example.invalid",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		smtpEnabled: true,
		smtpHost: "smtp.example.invalid",
		smtpPort: 587,
		smtpTls: false,
		smtpStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	});

	const attachments = new OutboxAttachmentService({
		outboxMessageService: repos.outboxMessage,
		outboxAttachmentService: repos.outboxAttachment,
		storage,
	});

	/** Runs after each step that outlives the process: a write to a row, or a job. */
	type AfterStep = () => Promise<void>;
	const service = (afterStep: AfterStep = async () => {}) => {
		const stepped =
			<A extends unknown[], R>(step: (...args: A) => Promise<R>) =>
			async (...args: A): Promise<R> => {
				const result = await step(...args);
				await afterStep();
				return result;
			};
		const { outboxMessage } = repos;
		const outboxMessageService = Object.assign(Object.create(outboxMessage), {
			create: stepped(outboxMessage.create.bind(outboxMessage)),
			createScheduled: stepped(
				outboxMessage.createScheduled.bind(outboxMessage),
			),
			updateIfStatus: stepped(outboxMessage.updateIfStatus.bind(outboxMessage)),
			updateIfUnchanged: stepped(
				outboxMessage.updateIfUnchanged.bind(outboxMessage),
			),
		});
		return new OutboxQueueService({
			outboxMessageService,
			outboxAttachmentService: attachments,
			outboxSchedulingPartService: repos.outboxSchedulingPart,
			accountService: repos.account,
			queue: {
				kind: "Standard",
				send: stepped(async ({ body }) => {
					jobs.push(JSON.parse(JSON.stringify(body)));
				}),
				sendBatch: () => Promise.reject(new Error("one job at a time")),
			},
		});
	};

	return {
		store,
		smtpAnswers,
		repos,
		ctx,
		account,
		attachments,
		jobs,
		service,
		/** The queue offers every job it holds, each one twice. */
		deliver: async (): Promise<void> => {
			for (const job of jobs.splice(0)) {
				await handleSendMessage(job, ctx, 1);
				await handleSendMessage(job, ctx, 2);
			}
		},
		row: async (): Promise<OutboxMessageItem | undefined> =>
			(await repos.outboxMessage.listByAccount(account.accountId)).items[0],
		port: smtp.port,
		/** The messages the server took in whole. */
		mails: (): number => smtp.mails.length,
		close: () => {
			smtp.close();
			store.close();
		},
	};
};

type World = Awaited<ReturnType<typeof openWorld>>;
type Send = (
	service: ReturnType<World["service"]>,
) => Promise<OutboxMessageItem>;

let w: World;

beforeEach(async () => {
	w = await openWorld();
});

afterEach(() => w.close());

const message = () => ({
	accountId: w.account.accountId,
	accountConfigId: ACCOUNT_CONFIG_ID,
	fromAddress: "alice@example.com",
	toAddresses: ["bob@example.com"],
	subject: "Quarterly numbers",
	textBody: "Hello Bob",
});

/** A forward that has nothing of its original in it. */
const forward = () => ({ ...message(), missingOriginalId: "original" });

/** Each way to send, as what is there before it and what the person sets off. */
const WAYS: Record<string, () => Promise<Send>> = {
	send: async () => {
		const draft = await w.service().createDraft(message());
		return (service) => service.send(ACCOUNT_CONFIG_ID, draft.outboxMessageId);
	},
	"send without the original": async () => {
		const { outboxMessageId } = await w.service().createDraft(forward());
		return (service) =>
			service.send(ACCOUNT_CONFIG_ID, outboxMessageId, "Send", true);
	},
	createAndSend: async () => (service) => service.createAndSend(message()),
	sendScheduled: async () => (service) =>
		service
			.storeScheduled([
				{
					message: message(),
					part: {
						calendarObjectId: "event-1",
						recipient: "bob@example.com",
						method: "Request",
						sequence: 0,
						icalData: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
					},
				},
			])
			.then((stored) => service.sendScheduled(stored))
			.then(([sent]) => sent),
};

const FILE = {
	accountConfigId: ACCOUNT_CONFIG_ID,
	filename: "report.pdf",
	contentType: "application/pdf",
	sizeBytes: 4,
};

/** Lets the request take `steps` steps, and then nothing of it runs any more. */
const stopAfter = async (
	steps: number,
	send: Send,
): Promise<"Stopped" | "Finished"> => {
	let taken = 0;
	return new Promise((resolve, reject) => {
		const service = w.service(() => {
			taken += 1;
			if (taken < steps) return Promise.resolve();
			resolve("Stopped");
			return new Promise(() => {});
		});
		send(service).then(() => resolve("Finished"), reject);
	});
};

for (const [way, prepare] of Object.entries(WAYS)) {
	describe(way, () => {
		for (const steps of [1, 2, 3]) {
			it(`leaves no message without a job when remit stops after step ${steps}`, async () => {
				await stopAfter(steps, await prepare());

				await w.deliver();

				const row = await w.row();
				assert.ok(row);
				if (row.status !== OutboxMessageStatus.sent) {
					assert.equal(row.status, OutboxMessageStatus.failed);
					assert.equal(w.mails(), 0);
					await w.service().send(ACCOUNT_CONFIG_ID, row.outboxMessageId);
					await w.deliver();
				}
				assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
				assert.equal(w.mails(), 1);
			});
		}

		it("sends once when the worker is faster than the request", async () => {
			const send = await prepare();

			const answer = await send(w.service(w.deliver));

			assert.equal(answer.status, OutboxMessageStatus.sent);
			assert.equal(w.mails(), 1);
		});

		it("answers queued when the job is on the queue and the row can't be written", async (t) => {
			const send = await prepare();
			t.mock.method(
				w.repos.outboxMessage,
				"updateIfUnchanged",
				() => Promise.reject(new Error("database is locked")),
				{ times: 1 },
			);

			const answer = await send(w.service());

			assert.equal(answer.status, OutboxMessageStatus.queued);
			await w.deliver();
			assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
			assert.equal(w.mails(), 1);
		});

		it("says that it was not sent when the job is a dead letter before the request wrote queued", async () => {
			const send = await prepare();

			await send(
				w.service(async () => {
					for (const job of w.jobs.splice(0))
						await handleDeadSendMessage(job, w.ctx);
				}),
			);

			assert.equal((await w.row())?.status, OutboxMessageStatus.failed);
			assert.equal(w.mails(), 0);
		});
	});
}

describe("a calendar mail that an earlier try stored", () => {
	const store = async () => (await WAYS.sendScheduled())(w.service());
	const stored = async (): Promise<OutboxMessageItem> => {
		await stopAfter(1, await WAYS.sendScheduled());
		const row = await w.row();
		assert.ok(row);
		assert.equal(row.status, OutboxMessageStatus.failed);
		return row;
	};

	it("goes out once, also when the person tries again twice", async () => {
		const row = await stored();

		await Promise.all([
			w.service().sendScheduled([row]),
			w.service().sendScheduled([row]),
		]);
		await w.deliver();

		assert.equal(w.mails(), 1);
		assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
	});

	it("doesn't go out when a newer one took its place", async () => {
		const row = await stored();
		await w.service().dropScheduled(ACCOUNT_CONFIG_ID, [row.outboxMessageId]);

		await store();
		await w
			.service()
			.sendScheduled([row])
			.catch(() => {});
		await w.deliver();

		assert.equal(w.mails(), 1);
	});
});

describe("a forward that has nothing of its original in it", () => {
	const saved = async (): Promise<string> =>
		(await w.service().createDraft(forward())).outboxMessageId;
	const isRefused = { name: "ForwardOriginalMissingError" };

	it("has no job after a refused send, and goes out once when the person chose that", async () => {
		const id = await saved();

		await assert.rejects(w.service().send(ACCOUNT_CONFIG_ID, id), isRefused);
		assert.deepEqual(w.jobs, []);
		await w.deliver();
		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.draft);

		await w.service().send(ACCOUNT_CONFIG_ID, id, "Send", true);
		assert.equal(w.jobs.length, 1);
		await w.deliver();
		assert.equal(w.mails(), 1);
		assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
	});

	it("has no job and no row after a refused create", async () => {
		await assert.rejects(w.service().createAndSend(forward()), isRefused);

		assert.deepEqual(w.jobs, []);
		assert.equal(await w.row(), undefined);
	});
});

describe("a job that was ordered on a row that has changed since", () => {
	const draft = () => w.service().createDraft(message());
	const stoppedAfterItsJob = async (): Promise<string> => {
		const { outboxMessageId } = await draft();
		await stopAfter(1, (service) =>
			service.send(ACCOUNT_CONFIG_ID, outboxMessageId),
		);
		assert.equal(w.jobs.length, 1);
		return outboxMessageId;
	};

	it("sends once when Send is pressed twice at the same moment", async () => {
		const { outboxMessageId } = await draft();
		const press = () => w.service().send(ACCOUNT_CONFIG_ID, outboxMessageId);

		await Promise.all([press(), press()]);
		assert.equal(w.jobs.length, 2);
		await w.deliver();

		assert.equal(w.mails(), 1);
		assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
	});

	it("sends when the request writes queued while the worker is reading", async () => {
		await stoppedAfterItsJob();
		const { outboxMessage } = w.repos;
		const overtaken = Object.assign(Object.create(outboxMessage), {
			get: async (accountConfigId: string, id: string) => {
				const read = await outboxMessage.get(accountConfigId, id);
				if (read.status === OutboxMessageStatus.draft) {
					await outboxMessage.updateIfUnchanged(accountConfigId, read, {
						status: OutboxMessageStatus.queued,
					});
				}
				return read;
			},
		});

		await handleSendMessage(
			w.jobs[0],
			{ ...w.ctx, ports: { ...w.repos, outboxMessage: overtaken } },
			1,
		);

		assert.equal(w.mails(), 1);
	});

	it("does not send what the person edited after a stop", async () => {
		const outboxMessageId = await stoppedAfterItsJob();
		await w.service().updateDraft(ACCOUNT_CONFIG_ID, outboxMessageId, {
			textBody: "Hello again",
		});

		await w.deliver();

		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.draft);
	});

	it("does not send from the first account when From changed after a stop", async () => {
		const outboxMessageId = await stoppedAfterItsJob();
		const accountId = await savedAccount(w.store.db);
		const moved = await w
			.service()
			.updateDraft(ACCOUNT_CONFIG_ID, outboxMessageId, {
				sender: { accountId, fromAddress: "carol@example.com" },
			});

		await w.deliver();

		assert.equal(w.mails(), 0);
		const row = await w.repos.outboxMessage.get(
			ACCOUNT_CONFIG_ID,
			moved.outboxMessageId,
		);
		assert.equal(row.status, OutboxMessageStatus.draft);
	});

	it("does not send what the person was told could not be sent", async () => {
		const { outboxMessageId } = await draft();
		const lostAnswer = w.service(async () => {
			if (w.jobs.length === 1) throw new Error("no answer from the queue");
		});
		await assert.rejects(
			lostAnswer.send(ACCOUNT_CONFIG_ID, outboxMessageId),
			/no answer from the queue/,
		);

		await w.deliver();

		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.failed);
	});

	it("does not send with a file that the person added after a stop", async () => {
		const outboxMessageId = await stoppedAfterItsJob();
		const added = await w.attachments.storeInline({
			accountConfigId: ACCOUNT_CONFIG_ID,
			outboxMessageId,
			filename: "report.pdf",
			contentType: "application/pdf",
			content: Buffer.from("%PDF"),
		});
		assert.ok(added.outcome === "Minted");
		const { outboxAttachmentId } = added.reservation;
		await w.attachments.complete({
			accountConfigId: ACCOUNT_CONFIG_ID,
			outboxMessageId,
			outboxAttachmentId,
		});

		await w.deliver();

		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.draft);
	});

	it("does not send a message that got a file while it was being queued", async () => {
		const { outboxMessageId } = await draft();
		const joinedByAFile = w.service(async () => {
			const row = await w.row();
			if (row?.status !== OutboxMessageStatus.draft) return;
			await w.attachments.mint({ ...FILE, outboxMessageId });
		});
		await assert.rejects(
			joinedByAFile.send(ACCOUNT_CONFIG_ID, outboxMessageId),
			/changed somewhere else at the same moment/,
		);

		await w.deliver();

		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.draft);
	});
});

describe("a mail that may have arrived, when the queue gives an error on sending it again", () => {
	const REASON = "It may already have been delivered.";
	const mayHaveArrived = async (): Promise<string> => {
		const { outboxMessageId } = await w.service().createDraft(message());
		await w.repos.outboxMessage.update(ACCOUNT_CONFIG_ID, outboxMessageId, {
			status: OutboxMessageStatus.unfiled,
			lastError: REASON,
		});
		return outboxMessageId;
	};
	const failingSend = async (id: string, isTaken: boolean): Promise<void> => {
		let isTold = false;
		const service = w.service(async () => {
			if (isTold) return;
			isTold = true;
			if (!isTaken) w.jobs.pop();
			throw new Error("no answer from the queue");
		});
		await assert.rejects(
			service.send(ACCOUNT_CONFIG_ID, id),
			/no answer from the queue/,
		);
	};
	const deliverToTwoWorkers = async (): Promise<void> => {
		const jobs = [...w.jobs];
		await Promise.allSettled(
			[...jobs, ...jobs].map((job) => handleSendMessage(job, w.ctx, 1)),
		);
		await w.deliver();
	};
	const others: Record<
		string,
		[(id: string) => Promise<unknown>, OutboxMessageItem["status"]]
	> = {
		send: [
			(id) => w.service().send(ACCOUNT_CONFIG_ID, id),
			OutboxMessageStatus.unfiled,
		],
		edit: [
			(id) => w.service().updateDraft(ACCOUNT_CONFIG_ID, id, { subject: "Hi" }),
			OutboxMessageStatus.draft,
		],
	};

	for (const isTaken of [false, true]) {
		const queue = isTaken ? "took the job" : "refused the job";

		it(`still says so, and only the person can send it, when the queue ${queue}`, async () => {
			const id = await mayHaveArrived();

			await failingSend(id, isTaken);
			await deliverToTwoWorkers();

			assert.equal(w.mails(), 0);
			const row = await w.row();
			assert.equal(row?.status, OutboxMessageStatus.unfiled);
			assert.equal(row?.lastError, REASON);
			await assert.rejects(
				w.service().send(ACCOUNT_CONFIG_ID, id, "Refuse"),
				/may already have arrived/,
			);
			await w.service().send(ACCOUNT_CONFIG_ID, id);
			await deliverToTwoWorkers();
			assert.equal(w.mails(), 1);
			assert.equal((await w.row())?.status, OutboxMessageStatus.sent);
		});

		for (const [name, [other, status]] of Object.entries(others)) {
			it(`sends nothing by itself when another ${name} read it before the queue ${queue}`, async (t) => {
				const id = await mayHaveArrived();
				const { outboxMessage } = w.repos;
				const get = outboxMessage.get.bind(outboxMessage);
				t.mock.method(
					outboxMessage,
					"get",
					async (accountConfigId: string, outboxMessageId: string) => {
						const read = await get(accountConfigId, outboxMessageId);
						await failingSend(id, isTaken);
						return read;
					},
					{ times: 1 },
				);

				await other(id);
				await deliverToTwoWorkers();

				assert.equal(w.mails(), 0);
				assert.equal((await w.row())?.status, status);
			});
		}
	}
});

describe("a mail that an older version left on queued", () => {
	const press = async (outboxMessageId: string): Promise<void> => {
		const service = w.service();
		await service.updateDraft(ACCOUNT_CONFIG_ID, outboxMessageId, {});
		await service.send(ACCOUNT_CONFIG_ID, outboxMessageId);
	};
	const update = (): void => {
		w.store.exec("UPDATE outbox_message SET updated_at = updated_at - 7200000");
		applyMigration(w.store, "mail", "20261223180956_outbox_queued_without_job");
	};
	/** The mail, and its first job. That has no `rowUpdatedAt`. */
	const leftOnQueued = async (): Promise<SendMessageEvent> => {
		const { outboxMessageId } = await w.service().createDraft(message());
		await w.service().send(ACCOUNT_CONFIG_ID, outboxMessageId);
		const { rowUpdatedAt: _, ...first } = w.jobs.splice(0)[0];
		return first as SendMessageEvent;
	};

	const isAt = async (
		status: OutboxMessageItem["status"],
		mails: number,
	): Promise<void> => {
		assert.equal((await w.row())?.status, status);
		assert.equal(w.mails(), mails);
	};

	it("sends nothing until the person asks when the first job comes before that", async () => {
		const job = await leftOnQueued();
		update();

		await handleSendMessage(job, w.ctx, 1);
		await isAt(OutboxMessageStatus.unfiled, 0);
		await handleDeadSendMessage(job, w.ctx);
		await isAt(OutboxMessageStatus.unfiled, 0);

		await press(job.outboxMessageId);
		await w.deliver();
		await isAt(OutboxMessageStatus.sent, 1);
	});

	it("sends once when the first job comes twice after the person sent it again", async () => {
		const job = await leftOnQueued();
		update();
		await press(job.outboxMessageId);

		await handleSendMessage(job, w.ctx, 1);
		await isAt(OutboxMessageStatus.sent, 1);
		await handleSendMessage(job, w.ctx, 2);
		await isAt(OutboxMessageStatus.sent, 1);

		await w.deliver();
		await isAt(OutboxMessageStatus.sent, 1);
	});

	it("sends once when the first job is refused after the person sent it again, and retried last", async () => {
		const job = await leftOnQueued();
		update();
		await press(job.outboxMessageId);

		w.smtpAnswers.rcptResponse = "451 4.3.0 Try again later\r\n";
		await assert.rejects(handleSendMessage(job, w.ctx, 1), /Try again later/);
		await isAt(OutboxMessageStatus.queued, 0);
		w.smtpAnswers.rcptResponse = undefined;

		await w.deliver();
		await isAt(OutboxMessageStatus.sent, 1);

		await handleSendMessage(job, w.ctx, 2);
		await isAt(OutboxMessageStatus.sent, 1);
	});

	it("asks the person once more when the first job is a dead letter after they sent it again", async () => {
		const job = await leftOnQueued();
		update();
		await press(job.outboxMessageId);

		await handleDeadSendMessage(job, w.ctx);
		await isAt(OutboxMessageStatus.unfiled, 0);
		await w.deliver();
		await isAt(OutboxMessageStatus.unfiled, 0);

		await press(job.outboxMessageId);
		await w.deliver();
		await isAt(OutboxMessageStatus.sent, 1);

		await handleDeadSendMessage(job, w.ctx);
		await isAt(OutboxMessageStatus.sent, 1);
	});

	it("says that it may have been sent when a try before the refused one got through", async () => {
		const job = await leftOnQueued();
		await handleSendMessage(job, w.ctx, 1);
		assert.equal(w.mails(), 1);
		// What 0.12 left after a stop before `sent` was stored and a 4xx on the
		// next delivery.
		await w.repos.outboxMessage.update(ACCOUNT_CONFIG_ID, job.outboxMessageId, {
			status: OutboxMessageStatus.queued,
		});

		update();
		await handleSendMessage(job, w.ctx, 3);

		const row = await w.row();
		assert.equal(row?.status, OutboxMessageStatus.unfiled);
		assert.equal(row?.sentAt, undefined);
		assert.match(String(row?.lastError), /may already have been delivered/);
		await assert.rejects(
			w.service().send(ACCOUNT_CONFIG_ID, job.outboxMessageId, "Refuse"),
			/may already have arrived/,
		);
		assert.equal(w.mails(), 1);
	});
});

describe("a person who signs in again in the middle of a send", () => {
	const signIn = (refreshToken: string) =>
		w.repos.account.update(w.account.accountId, {
			authType: AccountAuthType.Oauth,
			provider: "microsoft",
			connectionState: ConnectionState.NotAuthenticated,
			oauthRefreshTokenHash: JSON.stringify(
				serializeEncryptedPayload(sealed(refreshToken)),
			),
		});
	const signInAgain = async () => {
		await signIn("new");
		await w.service().sendWaitingForPassword(w.account.accountId);
	};

	/** A send worker that does `meanwhile` right after its call number `step`. */
	const worker = (
		oldSignIn: "works" | "is refused" | "has ended",
		refusingPort: number,
		step = 0,
		meanwhile: () => Promise<void> = async () => {},
	) => {
		const calls = { count: 0 };
		const counted =
			<A extends unknown[], R>(call: (...args: A) => R) =>
			async (...args: A): Promise<Awaited<R>> => {
				const answer = await call(...args);
				calls.count += 1;
				if (calls.count === step) await meanwhile();
				return answer;
			};
		const stepping = <T extends object>(target: T): T =>
			new Proxy(target, {
				get: (_, key) => {
					const member = Reflect.get(target, key);
					return typeof member === "function"
						? counted(member.bind(target))
						: member;
				},
			});
		let token = "";
		const connect = counted(() => {
			const isRefused = token === "old" && oldSignIn === "is refused";
			return net.connect(isRefused ? refusingPort : w.port, "127.0.0.1");
		});
		const ctx: SendMessageContext = {
			...w.ctx,
			ports: {
				...w.repos,
				account: stepping(w.repos.account),
				outboxMessage: stepping(w.repos.outboxMessage),
			},
			messageManagement: stepping(w.ctx.messageManagement),
			providers: providersFromSettings(providerPlugins, {}, noopLogger),
			tokenService: {
				getAccessToken: counted(async ({ refreshToken }) => {
					token = refreshToken;
					if (token === "old" && oldSignIn === "has ended") {
						throw new RefreshTokenError({
							kind: "reauth-required",
							code: "invalid_grant",
						});
					}
					return { accessToken: token, expiresAt: 0, grantedScopes: [] };
				}),
			},
			getSocket: async (_request, callback) => {
				callback(null, { connection: await connect() });
			},
		};
		return { ctx, calls };
	};

	for (const oldSignIn of ["works", "is refused", "has ended"] as const) {
		for (const other of ["the same", "another"] as const) {
			it(`gets the mail once from any step on, when the old sign-in ${oldSignIn} and ${other} process has the job too`, async (t) => {
				const refusing = await startFakeSmtp({
					authResponse: "535 5.7.8 Token rejected\r\n",
				});
				t.after(() => refusing.close());
				const { ctx } = worker(oldSignIn, refusing.port);
				const deliverAll = async () => {
					for (const job of w.jobs.splice(0)) {
						await handleSendMessage(job, ctx, 2);
						await handleDeadSendMessage(job, ctx);
					}
				};
				let endedByItself = 0;

				for (let step = 1, reached = true; reached; step += 1) {
					const before = w.mails();
					await signIn("old");
					const { outboxMessageId } = await w
						.service()
						.createAndSend(message());
					const [job] = w.jobs;
					assert.ok(job);
					const row = () =>
						w.repos.outboxMessage.get(ACCOUNT_CONFIG_ID, outboxMessageId);
					const later: Promise<void>[] = [];
					const first = worker(oldSignIn, refusing.port, step, async () => {
						await signInAgain();
						if (other === "another") {
							await handleSendMessage(job, { ...ctx, turns: new Map() }, 2);
						} else {
							later.push(handleSendMessage(job, ctx, 2));
						}
					});

					// It throws when the other process took the row, and comes back.
					await handleSendMessage(job, first.ctx, 1).catch(() => {});
					await Promise.all(later);
					await deliverAll();

					reached = first.calls.count >= step;
					const { status, lastError } = await row();
					if (status === OutboxMessageStatus.sent) {
						endedByItself += 1;
					} else {
						assert.match(String(lastError), /was not sent|to be reconnected/);
						assert.equal(w.mails(), before, `step ${step}`);
						await signInAgain();
						await w.service().send(ACCOUNT_CONFIG_ID, outboxMessageId);
						await deliverAll();
					}
					assert.equal((await row()).status, OutboxMessageStatus.sent);
					assert.equal(w.mails(), before + 1, `step ${step}`);
				}
				assert.ok(endedByItself > 0);
			});
		}
	}
});
