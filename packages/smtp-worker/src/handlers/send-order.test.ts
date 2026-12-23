import assert from "node:assert/strict";
import net from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { OutboxMessageItem } from "@remit/data-ports";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import { ConnectionState, OutboxMessageStatus } from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import {
	OutboxAttachmentService,
	OutboxQueueService,
	type SendMessageEvent,
} from "@remit/mailbox-service";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import { startFakeSmtp } from "@remit/smtp-service/test-fake-smtp";
import { createMockStorageService } from "@remit/storage-service";
import { handleSendMessage, type SendMessageContext } from "./send-message.js";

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
	const smtp = await startFakeSmtp();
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
		getSocket: (_request, callback) => {
			callback(null, { connection: net.connect(smtp.port, "127.0.0.1") });
		},
		maxAttempts: 3,
		turns: new Map(),
		recordSmtpFailure: () => {},
	};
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
		smtpStartTls: true,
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
		/** The messages the server took in whole. */
		mails: (): number =>
			smtp.received.filter((chunk) => chunk.includes("\r\n.\r\n")).length,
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

/** Each way to send, as what is there before it and what the person sets off. */
const WAYS: Record<string, () => Promise<Send>> = {
	send: async () => {
		const draft = await w.service().createDraft(message());
		return (service) => service.send(ACCOUNT_CONFIG_ID, draft.outboxMessageId);
	},
	createAndSend: async () => (service) => service.createAndSend(message()),
	createAndSendScheduled: async () => (service) =>
		service.createAndSendScheduled(message(), {
			calendarObjectId: "event-1",
			recipient: "bob@example.com",
			method: "Request",
			sequence: 0,
			icalData: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
		}),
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
	});
}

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
		const moved = await w
			.service()
			.updateDraft(ACCOUNT_CONFIG_ID, outboxMessageId, {
				sender: { accountId: "acc-2", fromAddress: "carol@example.com" },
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

	it("does not send a message that got a file while it was being queued", async () => {
		const { outboxMessageId } = await draft();
		const joinedByAFile = w.service(async () => {
			const row = await w.row();
			if (row?.status !== OutboxMessageStatus.draft) return;
			await w.attachments.mint({ ...FILE, outboxMessageId });
		});
		await assert.rejects(
			joinedByAFile.send(ACCOUNT_CONFIG_ID, outboxMessageId),
			/"report\.pdf" has not finished uploading/,
		);

		await w.deliver();

		assert.equal(w.mails(), 0);
		assert.equal((await w.row())?.status, OutboxMessageStatus.draft);
	});
});
