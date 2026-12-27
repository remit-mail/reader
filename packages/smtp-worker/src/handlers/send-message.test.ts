import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import type {
	CreateAccountInput,
	CreateOutboxMessageInput,
} from "@remit/data-ports";
import { APPENDED_UID_BY_SERVER } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAddressId } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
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
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import type { MailFailureKind } from "@remit/logger";
import { RefreshTokenError } from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import {
	contentHashOf,
	SENT_COPY_HEADERS,
} from "@remit/mailbox-service/content-hash";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import { SmtpConnectionError } from "@remit/smtp-service";
import {
	type FakeSmtp,
	type FakeSmtpOptions,
	loginsThatBreakOff,
	startFakeSmtp,
} from "@remit/smtp-service/test-fake-smtp";
import { createMockStorageService } from "@remit/storage-service";
import type { SendMessageEvent } from "../events.js";
import {
	handleDeadSendMessage,
	handleSendMessage,
	type SendMessageContext,
} from "./send-message.js";

const MAX_ATTEMPTS = 3;

const storedSecret = (plaintext: string): string =>
	JSON.stringify(
		serializeEncryptedPayload({
			encryptedDek: Buffer.from("dek"),
			encryptedData: Buffer.from(plaintext),
			iv: Buffer.from("iv"),
			authTag: Buffer.from("tag"),
		}),
	);

interface SocketRequest {
	host: string | undefined;
	port: string | number | undefined;
}

interface World {
	repos: ReturnType<typeof createSqliteRepositories>;
	smtp: FakeSmtp;
	queue: RecordingQueue;
	storage: ReturnType<typeof createMockStorageService>;
	requests: SocketRequest[];
	failures: MailFailureKind[];
	tokenRequests: string[];
	ctx: SendMessageContext;
	close: () => void;
}

const submission = {
	host: "smtp.example.test",
	port: 465,
	tls: true,
	startTls: false,
};

const openWorld = async (smtpOptions: FakeSmtpOptions = {}): Promise<World> => {
	const store = createShippedSqliteDb();
	const repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const smtp = await startFakeSmtp(smtpOptions);
	const queue = recordingQueue();
	const storage = createMockStorageService();
	const requests: SocketRequest[] = [];
	const failures: MailFailureKind[] = [];
	const tokenRequests: string[] = [];
	const ctx: SendMessageContext = {
		ports: repos,
		secrets: {
			encrypt: async (plaintext) => ({
				encryptedDek: Buffer.from("dek"),
				encryptedData: Buffer.from(plaintext),
				iv: Buffer.from("iv"),
				authTag: Buffer.from("tag"),
			}),
			decrypt: async (payload) => payload.encryptedData.toString(),
		},
		storage,
		messageManagement: queue,
		tokenService: {
			getAccessToken: async ({ accountId }) => {
				tokenRequests.push(accountId);
				return { accessToken: "access-token", expiresAt: 0, grantedScopes: [] };
			},
		},
		providers: async () => [
			{ provider: madeUpProvider() },
			{
				provider: madeUpProvider({
					key: "files-a-copy",
					mail: { imap: submission, smtp: submission, savesSentCopy: true },
				}),
			},
		],
		getSocket: (request, callback) => {
			requests.push({ host: request.host, port: request.port });
			const connection = net.connect(smtp.port, "127.0.0.1", () =>
				callback(null, { connection }),
			);
		},
		maxAttempts: MAX_ATTEMPTS,
		turns: new Map(),
		recordSmtpFailure: (kind) => failures.push(kind),
	};
	return {
		repos,
		smtp,
		queue,
		storage,
		requests,
		failures,
		tokenRequests,
		ctx,
		close: () => {
			smtp.close();
			store.close();
		},
	};
};

interface Arranged {
	accountId: string;
	accountConfigId: string;
	outboxMessageId: string;
	event: SendMessageEvent;
}

const arrange = async (
	w: World,
	options: {
		account?: Partial<CreateAccountInput>;
		outbox?: Partial<CreateOutboxMessageInput>;
	} = {},
): Promise<Arranged> => {
	await ensureAccountConfig(w.repos.accountConfig, "cfg-1");
	const account = await w.repos.account.create({
		accountConfigId: "cfg-1",
		username: "alice@example.com",
		email: "alice@example.com",
		passwordHash: storedSecret("smtp-password"),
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
		...options.account,
	});
	const outbox = await w.repos.outboxMessage.create({
		accountId: account.accountId,
		accountConfigId: account.accountConfigId,
		fromAddress: "alice@example.com",
		toAddresses: ["bob@example.com"],
		subject: "Quarterly numbers",
		textBody: "Hello Bob",
		messageIdValue: "<send-1@example.com>",
		status: OutboxMessageStatus.queued,
		...options.outbox,
	});
	return {
		accountId: account.accountId,
		accountConfigId: account.accountConfigId,
		outboxMessageId: outbox.outboxMessageId,
		event: {
			type: "SEND_MESSAGE",
			eventId: "evt-1",
			timestamp: 0,
			accountId: account.accountId,
			outboxMessageId: outbox.outboxMessageId,
		},
	};
};

const outboxRow = (w: World, a: Arranged) =>
	w.repos.outboxMessage.get(a.accountConfigId, a.outboxMessageId);

/** The messages the server took in whole. */
const mailsTaken = (w: World): number => w.smtp.mails.length;

/** Several slices long, and no slice looks like another. */
const LARGE_FILE = Buffer.from(
	Array.from({ length: 300_000 }, (_, i) => (i * 31 + (i >> 8)) % 256),
);

/** The bytes of the one file in what the server received. */
const fileInMail = (w: World): Buffer => {
	const [, part = ""] = w.smtp.received
		.join("")
		.split(/Content-Disposition: attachment[\s\S]*?\r\n\r\n/);
	return Buffer.from(part.split("\r\n--")[0] ?? "", "base64");
};

const accountRow = (w: World, a: Arranged) => w.repos.account.get(a.accountId);

const attach = async (
	w: World,
	a: Arranged,
	file: { id?: string; filename: string; content: Buffer | null },
): Promise<void> => {
	const outboxAttachmentId = file.id ?? `att-${file.filename}`;
	const reserved = await w.repos.outboxAttachment.reserve(
		{
			outboxAttachmentId,
			outboxMessageId: a.outboxMessageId,
			accountId: a.accountId,
			accountConfigId: a.accountConfigId,
			filename: file.filename,
			contentType: "application/pdf",
			sizeBytes: file.content?.length ?? 4,
			storageKey: `key/${outboxAttachmentId}`,
			reservationExpiresAt: Math.floor(Date.now() / 1000) + 3600,
		},
		{
			maxTotalBytes: 1_000_000,
			maxCount: 10,
			nowSeconds: Math.floor(Date.now() / 1000),
		},
	);
	assert.equal(reserved.outcome, "Reserved");
	await w.repos.outboxAttachment.markStored(
		a.accountConfigId,
		outboxAttachmentId,
		file.content?.length ?? 4,
		{
			maxTotalBytes: 25 * 1024 * 1024,
			maxCount: 25,
			nowSeconds: Math.floor(Date.now() / 1000),
		},
	);
	if (file.content === null) return;
	await w.storage.storeOutboxAttachment({
		accountConfigId: a.accountConfigId,
		accountId: a.accountId,
		outboxMessageId: a.outboxMessageId,
		outboxAttachmentId,
		content: file.content,
	});
};

const closedPort = (): Promise<number> =>
	new Promise((resolve) => {
		const server = net.createServer();
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});

const socketTo =
	(port: number): SendMessageContext["getSocket"] =>
	(_request, callback) => {
		callback(null, { connection: net.connect(port, "127.0.0.1") });
	};

const seedAddress = async (w: World, email: string): Promise<string> => {
	const addressId = deriveAddressId("cfg-1", email);
	const [localPart = "", domain = ""] = email.split("@");
	await w.repos.address.upsertAddress({
		addressId,
		accountConfigId: "cfg-1",
		localPart,
		domain,
		normalizedEmail: email,
		normalizedCompound: email,
	});
	return addressId;
};

const assertBlockedOnReauth = async (w: World, a: Arranged): Promise<void> => {
	const row = await outboxRow(w, a);
	assert.equal(row.status, OutboxMessageStatus.blocked);
	assert.match(String(row.lastError), /reconnected/i);
	assert.match(String(row.lastError), /Reconnect/);
};

let w: World;

beforeEach(async () => {
	w = await openWorld();
});

afterEach(() => w.close());

describe("handleSendMessage", () => {
	it("sends over the context's socket, marks the row sent and queues the Sent copy", async () => {
		const a = await arrange(w, {
			outbox: { lastError: "stale error from a prior attempt" },
		});

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.requests, [{ host: "smtp.example.invalid", port: 587 }]);
		assert.match(w.smtp.received.join(""), /Subject: Quarterly numbers/);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.sent);
		assert.equal(row.lastError, undefined);
		assert.deepEqual(
			w.queue.sent.map(({ body }) => [
				body.type,
				body.accountId,
				body.outboxMessageId,
			]),
			[["APPEND_SENT_MESSAGE", a.accountId, a.outboxMessageId]],
		);
	});

	it("sends every file the draft carries as a part of the message", async () => {
		const a = await arrange(w);
		await attach(w, a, {
			filename: "report.pdf",
			content: Buffer.from("%PDF-1.4"),
		});

		await handleSendMessage(a.event, w.ctx, 1);

		assert.match(w.smtp.received.join(""), /filename=report\.pdf/);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	it("retries a message whose files could not be read, below the budget", async () => {
		const a = await arrange(w);
		await attach(w, a, {
			id: "att-1",
			filename: "payroll.xlsx",
			content: null,
		});

		await assert.rejects(
			() => handleSendMessage(a.event, w.ctx, 1),
			(error: unknown) => {
				assert.match(inspect(error), /Attachment att-1 could not be read/);
				assert.doesNotMatch(inspect(error), /payroll\.xlsx/);
				return true;
			},
		);

		assert.deepEqual(w.requests, [], "never dialled the server");
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
	});

	it("settles a message whose files cannot be read as failed, naming the file, at the budget", async () => {
		const a = await arrange(w);
		await attach(w, a, { filename: "payroll.xlsx", content: null });

		await handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS);

		assert.deepEqual(w.requests, []);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(
			row.lastError,
			'"payroll.xlsx" could not be read, so this message was not sent. Remove it, attach it again, and send.',
		);
	});

	it("sends nothing when one of the files is gone", async () => {
		const a = await arrange(w);
		await attach(w, a, { filename: "first.pdf", content: LARGE_FILE });
		await attach(w, a, { filename: "second.pdf", content: null });

		await assert.rejects(() => handleSendMessage(a.event, w.ctx, 1));

		assert.deepEqual(w.requests, []);
	});

	for (const [change, content] of [
		["changes", Buffer.from("another file")],
		["goes away", null],
	] as const) {
		it(`sends a file as it was read when it ${change} while the mail goes out`, async () => {
			const a = await arrange(w);
			await attach(w, a, { filename: "report.pdf", content: LARGE_FILE });
			const key = [
				a.accountConfigId,
				a.accountId,
				a.outboxMessageId,
				"att-report.pdf",
			] as const;
			const getSocket: SendMessageContext["getSocket"] = (request, callback) =>
				w.ctx.getSocket(request, (error, socket) => {
					if (!socket) return callback(error, socket);
					socket.connection?.once("data", () =>
						content
							? w.storage.storeOutboxAttachment({
									accountConfigId: a.accountConfigId,
									accountId: a.accountId,
									outboxMessageId: a.outboxMessageId,
									outboxAttachmentId: "att-report.pdf",
									content,
								})
							: w.storage.deleteOutboxAttachment(...key),
					);
					callback(error, socket);
				});

			await handleSendMessage(a.event, { ...w.ctx, getSocket }, 1);

			assert.deepEqual(
				await w.storage.retrieveOutboxAttachment(...key),
				content,
			);
			assert.ok(fileInMail(w).equals(LARGE_FILE));
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		});
	}

	it("delivers no half mail when the connection drops inside a file, and the whole mail on the next try", async () => {
		const a = await arrange(w);
		await attach(w, a, { filename: "report.pdf", content: LARGE_FILE });
		const cutHalfway: SendMessageContext["getSocket"] = (
			_request,
			callback,
		) => {
			const connection = net.connect(w.smtp.port, "127.0.0.1", () =>
				callback(null, { connection }),
			);
			const write = connection._write.bind(connection);
			connection._write = (chunk, encoding, done) => {
				if (connection.bytesWritten > LARGE_FILE.length / 2) {
					connection.destroy();
					return;
				}
				write(chunk, encoding, done);
			};
		};

		await assert.rejects(
			() => handleSendMessage(a.event, { ...w.ctx, getSocket: cutHalfway }, 1),
			SmtpConnectionError,
		);

		assert.match(w.smtp.received.join(""), /filename=report\.pdf/);
		assert.equal(mailsTaken(w), 0);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);

		w.smtp.received.length = 0;
		await handleSendMessage(a.event, w.ctx, 2);

		assert.equal(mailsTaken(w), 1);
		assert.ok(fileInMail(w).equals(LARGE_FILE));
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	it("marks status `blocked` when SMTP is disabled — never `sent`", async () => {
		const a = await arrange(w, { account: { smtpEnabled: false } });

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.requests, [], "send must not be attempted");
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.blocked);
		assert.match(String(row.lastError), /has no mail server to send with/);
		assert.deepEqual(w.queue.sent, [], "must not enqueue APPEND_SENT_MESSAGE");
	});

	it("marks status `failed` (not `sent`) on a permanent SMTP refusal, counting no engagement", async () => {
		w.close();
		w = await openWorld({ dataFinalResponse: "554 5.7.1 Rejected\r\n" });
		const a = await arrange(w);
		const bob = await seedAddress(w, "bob@example.com");

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(row.lastSmtpCode, 554);
		assert.equal(
			row.lastError,
			"The mail server refused this message: 554 5.7.1 Rejected",
		);
		assert.deepEqual(w.queue.sent, []);
		const address = await w.repos.address.getAddress("cfg-1", bob);
		assert.equal(address.outboundCount ?? 0, 0);
	});

	it("reverts to `queued` and rethrows on a transient SMTP refusal", async () => {
		w.close();
		w = await openWorld({ dataFinalResponse: "451 4.3.0 Try later\r\n" });
		const a = await arrange(w);

		await assert.rejects(
			() => handleSendMessage(a.event, w.ctx, 1),
			/SMTP transient error/,
		);

		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
	});

	for (const status of [
		OutboxMessageStatus.draft,
		OutboxMessageStatus.sent,
		OutboxMessageStatus.unfiled,
		OutboxMessageStatus.failed,
	]) {
		it(`never sends a row at \`${status}\``, async () => {
			const a = await arrange(w, { outbox: { status } });

			await handleSendMessage(a.event, w.ctx, 1);

			assert.deepEqual(w.requests, []);
			assert.equal((await outboxRow(w, a)).status, status);
		});
	}

	it("settles the row as unfiled when the append event cannot be queued", async () => {
		const a = await arrange(w);
		w.queue.answer(() => Promise.reject(new Error("queue unreachable")));

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.unfiled);
		assert.match(String(row.lastError), /^This message was sent, but /);
	});

	it("drops the event when the account is deleted (tombstone fence)", async () => {
		const a = await arrange(w);
		await w.repos.account.update(a.accountId, { deletedAt: Date.now() });

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.requests, []);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
		assert.deepEqual(w.queue.sent, []);
	});

	it("drops the event when the account's row is gone", async () => {
		const a = await arrange(w);
		const event = { ...a.event, accountId: randomUUID() };

		await handleSendMessage(event, w.ctx, 1);

		assert.deepEqual(w.requests, []);
		assert.deepEqual(w.queue.sent, []);
	});

	it("increments outboundCount once per unique recipient on a successful send", async () => {
		const a = await arrange(w, {
			outbox: {
				toAddresses: ["bob@example.com", "BOB@example.com"],
				ccAddresses: ["carol@example.com"],
				bccAddresses: ["dave@example.com"],
			},
		});
		const ids = await Promise.all(
			["bob@example.com", "carol@example.com", "dave@example.com"].map(
				(email) => seedAddress(w, email),
			),
		);

		await handleSendMessage(a.event, w.ctx, 1);

		const counts = await Promise.all(
			ids.map(
				async (id) =>
					(await w.repos.address.getAddress("cfg-1", id)).outboundCount,
			),
		);
		assert.deepEqual(counts, [1, 1, 1]);
	});

	it("does not fail the send when the engagement counters throw", async () => {
		const a = await arrange(w);
		const address = Object.create(w.repos.address);
		address.incrementOutboundCount = async () => {
			throw new Error("simulated outage");
		};

		await handleSendMessage(
			a.event,
			{ ...w.ctx, ports: { ...w.repos, address } },
			1,
		);

		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		assert.equal(w.queue.sent.length, 1, "append must still emit");
	});
});

describe("handleSendMessage claims a message before it sends it (issue #1808)", () => {
	const withOutbox = (
		overrides: Partial<SendMessageContext["ports"]["outboxMessage"]>,
	): SendMessageContext => ({
		...w.ctx,
		ports: {
			...w.repos,
			outboxMessage: Object.assign(
				Object.create(w.repos.outboxMessage),
				overrides,
			),
		},
	});

	/** The context of another process on the same storage. */
	const elsewhere = (): SendMessageContext => ({ ...w.ctx, turns: new Map() });

	const failingResult = (): SendMessageContext =>
		withOutbox({
			updateIfClaimed: async () => {
				throw new Error("database is locked");
			},
		});

	it("settles `unfiled` on the next delivery when the result of a send was not stored", async () => {
		const a = await arrange(w);
		await assert.rejects(
			() => handleSendMessage(a.event, failingResult(), 1),
			/database is locked/,
		);

		await handleSendMessage(a.event, w.ctx, 2);

		assert.equal(mailsTaken(w), 1);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.unfiled);
		assert.match(String(row.lastError), /may already have been delivered/);
	});

	it("settles `unfiled` from the dead letter when no delivery is left", async () => {
		const a = await arrange(w);
		await assert.rejects(() =>
			handleSendMessage(a.event, failingResult(), MAX_ATTEMPTS),
		);

		await handleDeadSendMessage(a.event, w.ctx);

		assert.equal(mailsTaken(w), 1);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.unfiled);
	});

	it("settles `failed` from the dead letter what never got to its send", async () => {
		const a = await arrange(w);

		await handleDeadSendMessage({ ...a.event, rowUpdatedAt: 1 }, w.ctx);

		assert.deepEqual(w.requests, []);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.match(String(row.lastError), /was not sent/);
	});

	it("settles `unfiled` from the dead letter of an older version, which may have sent it", async () => {
		const a = await arrange(w);

		await handleDeadSendMessage(a.event, w.ctx);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.unfiled);
		assert.match(String(row.lastError), /may already have been delivered/);
	});

	it("sends in the last delivery what an overlapping one gave back", async () => {
		const a = await arrange(w);
		const refused = await closedPort();
		const later: Promise<void>[] = [];

		await assert.rejects(
			() =>
				handleSendMessage(
					a.event,
					{
						...w.ctx,
						getSocket: (request, callback) => {
							later.push(handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS));
							socketTo(refused)(request, callback);
						},
					},
					MAX_ATTEMPTS - 1,
				),
			SmtpConnectionError,
		);
		await Promise.all(later);

		assert.equal(mailsTaken(w), 1);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	it("says `failed` for what did not leave when a delivery in another process ended the job meanwhile", async () => {
		const a = await arrange(w);
		const refused = await closedPort();

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				getSocket: async (request, callback) => {
					await handleSendMessage(a.event, elsewhere(), 2);
					socketTo(refused)(request, callback);
				},
			},
			1,
		);

		assert.equal(mailsTaken(w), 0);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(
			row.lastError,
			"Remit couldn't connect to the mail server. Send this message again later.",
		);
	});

	it("keeps its job when it loses the row to a delivery that is sending", async () => {
		const a = await arrange(w, {
			account: { connectionState: ConnectionState.ReauthRequired },
		});
		const claimedMeanwhile = withOutbox({
			updateIfUnchanged: async (accountConfigId, read, input) => {
				await w.repos.outboxMessage.updateIfUnchanged(accountConfigId, read, {
					status: OutboxMessageStatus.sending,
				});
				return w.repos.outboxMessage.updateIfUnchanged(
					accountConfigId,
					read,
					input,
				);
			},
		});

		await assert.rejects(() => handleSendMessage(a.event, claimedMeanwhile, 2));

		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sending);
	});

	it("sends on a later delivery what certainly did not leave", async () => {
		const a = await arrange(w);

		await assert.rejects(
			async () =>
				handleSendMessage(
					a.event,
					{ ...w.ctx, getSocket: socketTo(await closedPort()) },
					1,
				),
			SmtpConnectionError,
		);
		await handleSendMessage(a.event, w.ctx, 2);

		assert.equal(mailsTaken(w), 1);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	for (const status of [
		OutboxMessageStatus.draft,
		OutboxMessageStatus.queued,
		OutboxMessageStatus.sending,
	]) {
		it(`stops a send that lost its claim, and leaves the row at \`${status}\``, async () => {
			const a = await arrange(w);

			await handleSendMessage(
				a.event,
				{
					...w.ctx,
					getSocket: async (request, callback) => {
						await w.repos.outboxMessage.update(
							a.accountConfigId,
							a.outboxMessageId,
							{ status },
						);
						w.ctx.getSocket(request, callback);
					},
				},
				1,
			);

			assert.equal(w.requests.length, 1);
			assert.equal(mailsTaken(w), 0);
			assert.equal((await outboxRow(w, a)).status, status);
			assert.deepEqual(w.queue.sent, []);
		});
	}

	it("stops a send whose message was discarded meanwhile", async () => {
		const a = await arrange(w);

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				getSocket: async (request, callback) => {
					await w.repos.outboxMessage.delete(
						a.accountConfigId,
						a.outboxMessageId,
					);
					w.ctx.getSocket(request, callback);
				},
			},
			1,
		);

		assert.equal(mailsTaken(w), 0);
		assert.deepEqual(w.queue.sent, []);
	});

	describe("when the claim can't be read before the end of the message", () => {
		/** The storage answers until the message is on its way. */
		const unreadable = (
			more: Parameters<typeof withOutbox>[0] = {},
		): SendMessageContext =>
			withOutbox({
				get: (async (accountConfigId: string, outboxMessageId: string) => {
					if (w.requests.length > 0) throw new Error("database is locked");
					return w.repos.outboxMessage.get(accountConfigId, outboxMessageId);
				}) as SendMessageContext["ports"]["outboxMessage"]["get"],
				...more,
			});

		it("sends on the next delivery", async () => {
			const a = await arrange(w);

			await assert.rejects(
				() => handleSendMessage(a.event, unreadable(), 1),
				/database is locked/,
			);

			assert.equal(mailsTaken(w), 0);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
			await handleSendMessage(a.event, w.ctx, 2);
			assert.equal(mailsTaken(w), 1);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		});

		it("says that it was not sent when no delivery is left", async () => {
			const a = await arrange(w);

			await handleSendMessage(a.event, unreadable(), MAX_ATTEMPTS);

			assert.equal(mailsTaken(w), 0);
			const row = await outboxRow(w, a);
			assert.equal(row.status, OutboxMessageStatus.failed);
			assert.match(String(row.lastError), /was not sent/);
		});

		it("says that it may have been sent when the storage took no write either", async () => {
			const a = await arrange(w);
			const down = unreadable({
				updateIfClaimed: async () => {
					throw new Error("database is locked");
				},
			});

			await assert.rejects(() => handleSendMessage(a.event, down, 1));
			await handleSendMessage(a.event, w.ctx, 2);

			assert.equal(mailsTaken(w), 0);
			const row = await outboxRow(w, a);
			assert.equal(row.status, OutboxMessageStatus.unfiled);
			assert.match(String(row.lastError), /may already have been delivered/);
		});
	});

	it("does not send a message that was edited after it was read", async () => {
		const a = await arrange(w);
		const edited = withOutbox({
			updateIfUnchanged: async (accountConfigId, read, input) => {
				await w.repos.outboxMessage.update(accountConfigId, a.outboxMessageId, {
					status: OutboxMessageStatus.draft,
					textBody: "Hello again",
				});
				return w.repos.outboxMessage.updateIfUnchanged(
					accountConfigId,
					read,
					input,
				);
			},
		});

		await assert.rejects(() => handleSendMessage(a.event, edited, 1));

		assert.deepEqual(w.requests, []);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.draft);
	});

	it("skips a delivery whose row was filed and removed", async () => {
		const a = await arrange(w);
		await w.repos.outboxMessage.delete(a.accountConfigId, a.outboxMessageId);

		await handleSendMessage(a.event, w.ctx, 2);

		assert.deepEqual(w.requests, []);
	});
});

describe("handleSendMessage OAuth reauth/ACK contract", () => {
	const oauthAccount = {
		authType: AccountAuthType.Oauth,
		provider: "example",
		passwordHash: undefined,
		oauthRefreshTokenHash: storedSecret("refresh-token"),
	};
	const accountWhoseServerFilesACopy = {
		...oauthAccount,
		provider: "files-a-copy",
	};

	it("sends once on a later delivery when a login breaks off, and leaves the account signed in", async (t) => {
		for (const { options } of loginsThatBreakOff().filter(
			({ refused }) => !refused,
		)) {
			const breaksOff = await startFakeSmtp(options);
			t.after(breaksOff.close);
			const a = await arrange(w, { account: oauthAccount });

			await assert.rejects(
				() =>
					handleSendMessage(
						a.event,
						{ ...w.ctx, getSocket: socketTo(breaksOff.port) },
						1,
					),
				SmtpConnectionError,
			);

			assert.deepEqual(breaksOff.received, []);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
			assert.equal(
				(await accountRow(w, a)).connectionState,
				ConnectionState.Authenticated,
			);

			w.smtp.mails.length = 0;
			await handleSendMessage(a.event, w.ctx, 2);
			await handleSendMessage(a.event, w.ctx, 3);
			assert.equal(mailsTaken(w), 1);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		}
	});

	it("keeps that an earlier send may have arrived, however the next one ends", async (t) => {
		for (const authResponse of ["454 4.7.0 Later\r\n", "535 5.7.8 No\r\n"]) {
			const a = await arrange(w, { account: accountWhoseServerFilesACopy });
			const sendOn = async (options: FakeSmtpOptions) => {
				const server = await startFakeSmtp(options);
				t.after(server.close);
				const ctx = { ...w.ctx, getSocket: socketTo(server.port) };
				for (let count = 1; count <= MAX_ATTEMPTS; count += 1)
					await handleSendMessage(a.event, ctx, count).catch(() => {});
				return outboxRow(w, a);
			};
			const first = await sendOn({ dropAfterData: true });
			assert.equal(first.status, OutboxMessageStatus.unfiled);
			assert.ok(first.mayHaveArrivedAt);
			await w.repos.outboxMessage.update(a.accountConfigId, a.outboxMessageId, {
				status: OutboxMessageStatus.queued,
				lastError: null,
			});

			const next = await sendOn({ authResponse });

			assert.ok(next.lastError);
			assert.notEqual(next.status, OutboxMessageStatus.unfiled);
			assert.equal(next.mayHaveArrivedAt, first.mayHaveArrivedAt);
		}
	});

	it("says what went out only when the server files a copy by itself", async () => {
		for (const [account, filesCopy] of [
			[accountWhoseServerFilesACopy, true],
			[oauthAccount, false],
		] as const) {
			w.smtp.received.length = 0;
			w.queue.sent.length = 0;
			const a = await arrange(w, {
				account,
				outbox: { textBody: ".A dot first\nand another line" },
			});

			await handleSendMessage(a.event, w.ctx, 1);

			const taken = w.smtp.received
				.join("")
				.replace(/\r\n\.\r\n$/, "\r\n")
				.replace(/^\.\./gm, ".");
			assert.equal(
				w.queue.sent[0]?.body.filedContentHash,
				filesCopy
					? contentHashOf(Buffer.from(taken), SENT_COPY_HEADERS)
					: undefined,
			);
		}
	});

	it("is sent, also when the search for the server's own copy can't be queued", async () => {
		const a = await arrange(w, { account: accountWhoseServerFilesACopy });
		w.queue.answer(async () => {
			throw new Error("the queue is down");
		});

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.sent);
		assert.equal(row.lastError, undefined);
		assert.equal(row.appendedUid, APPENDED_UID_BY_SERVER);
		assert.equal(row.textBody, "Hello Bob");
	});

	it("blocks the message when the account already needs reauth (issue #1152)", async () => {
		const a = await arrange(w, {
			account: { ...oauthAccount, connectionState: "reauth_required" },
		});

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.tokenRequests, [], "must not resolve credentials");
		assert.deepEqual(w.requests, [], "must not send");
		assert.equal((await accountRow(w, a)).connectionState, "reauth_required");
		await assertBlockedOnReauth(w, a);
	});

	it("flips to reauth_required and ACKs when the refresh token is revoked", async () => {
		const a = await arrange(w, { account: oauthAccount });

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				tokenService: {
					getAccessToken: async () => {
						throw new RefreshTokenError({
							kind: "reauth-required",
							code: "invalid_grant",
						});
					},
				},
			},
			1,
		);

		assert.deepEqual(w.requests, [], "must not send");
		assert.equal((await accountRow(w, a)).connectionState, "reauth_required");
		await assertBlockedOnReauth(w, a);
	});

	it("blocks the message until the person signs in, when the account has no sign-in any more", async () => {
		const a = await arrange(w, {
			account: { ...oauthAccount, oauthRefreshTokenHash: undefined },
		});

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.requests, []);
		assert.equal((await accountRow(w, a)).connectionState, "reauth_required");
		await assertBlockedOnReauth(w, a);
	});

	it("sends with the app password of an account whose calendar sign-in ended", async () => {
		const a = await arrange(w, { account: { provider: "example" } });

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.tokenRequests, []);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	for (const [what, refusesLogin] of [
		["the old sign-in had ended", false],
		["the server refused the old sign-in", true],
	] as const) {
		it(`sends once with the new sign-in when ${what}`, async (t) => {
			const a = await arrange(w, { account: oauthAccount });
			const tokensOf: string[] = [];
			const signInAgain = () =>
				w.repos.account.update(a.accountId, {
					oauthRefreshTokenHash: storedSecret("newer"),
					connectionState: ConnectionState.NotAuthenticated,
				});
			const { getSocket } = w.ctx;
			const refusing = await startFakeSmtp({
				authResponse: "535 5.7.8 Token rejected\r\n",
			});
			t.after(() => refusing.close());

			await handleSendMessage(
				a.event,
				{
					...w.ctx,
					tokenService: {
						getAccessToken: async ({ refreshToken }) => {
							tokensOf.push(refreshToken);
							if (refreshToken !== "newer" && !refusesLogin) {
								await signInAgain();
								throw new RefreshTokenError({
									kind: "reauth-required",
									code: "invalid_grant",
								});
							}
							return { accessToken: "a", expiresAt: 0, grantedScopes: [] };
						},
					},
					getSocket: (request, callback) => {
						if (tokensOf.includes("newer")) return getSocket(request, callback);
						signInAgain().then(() => {
							const connection = net.connect(refusing.port, "127.0.0.1", () =>
								callback(null, { connection }),
							);
						});
					},
				},
				MAX_ATTEMPTS,
			);

			assert.deepEqual(tokensOf, ["refresh-token", "newer"]);
			assert.equal(mailsTaken(w), 1);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
			const account = await accountRow(w, a);
			assert.equal(account.connectionState, ConnectionState.NotAuthenticated);
			assert.equal(account.oauthRefreshTokenHash, storedSecret("newer"));
		});
	}

	it("blocks the message, as one that did not arrive, when the server refuses the new sign-in too", async () => {
		w.close();
		w = await openWorld({ authResponse: "535 5.7.8 Token rejected\r\n" });
		const a = await arrange(w, { account: oauthAccount });
		const { getSocket } = w.ctx;

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				getSocket: async (request, callback) => {
					if (w.requests.length === 0)
						await w.repos.account.update(a.accountId, {
							oauthRefreshTokenHash: storedSecret("newer"),
						});
					getSocket(request, callback);
				},
			},
			MAX_ATTEMPTS,
		);

		assert.equal(w.smtp.authCommands.length, 2);
		await assertBlockedOnReauth(w, a);
		assert.equal((await outboxRow(w, a)).mayHaveArrivedAt, undefined);
	});

	for (const [what, sendsAgain, status] of [
		["another process ended the job", false, OutboxMessageStatus.failed],
		["the person sent it again", true, OutboxMessageStatus.sent],
	] as const) {
		it(`leaves the row at \`${status}\` when the old sign-in is refused after ${what}`, async (t) => {
			const a = await arrange(w, { account: oauthAccount });
			const refusing = await startFakeSmtp({
				authResponse: "535 5.7.8 Token rejected\r\n",
			});
			t.after(() => refusing.close());
			const deliverElsewhere = () =>
				handleSendMessage(a.event, { ...w.ctx, turns: new Map() }, 2);

			await handleSendMessage(
				a.event,
				{
					...w.ctx,
					getSocket: async (request, callback) => {
						await deliverElsewhere();
						await w.repos.account.update(a.accountId, {
							oauthRefreshTokenHash: storedSecret("newer"),
						});
						if (sendsAgain) {
							await w.repos.outboxMessage.update(
								a.accountConfigId,
								a.outboxMessageId,
								{ status: OutboxMessageStatus.queued },
							);
							await deliverElsewhere();
						}
						socketTo(refusing.port)(request, callback);
					},
				},
				1,
			);

			assert.equal(refusing.authCommands.length, 1);
			assert.equal(mailsTaken(w), sendsAgain ? 1 : 0);
			const row = await outboxRow(w, a);
			assert.equal(row.status, status);
			if (!sendsAgain) assert.match(String(row.lastError), /was not sent/);
		});
	}

	it("settles `blocked` and never retries for an account storing no credential (issue #1120)", async () => {
		const a = await arrange(w, { account: { passwordHash: undefined } });

		await handleSendMessage(a.event, w.ctx, 1);

		assert.deepEqual(w.requests, [], "must not send");
		assert.equal(
			(await accountRow(w, a)).connectionState,
			"credentials_missing",
		);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.blocked);
	});

	for (const [what, saved] of [
		["password was saved", { passwordHash: storedSecret("smtp-password") }],
		["account got a sign-in", accountWhoseServerFilesACopy],
	] as const) {
		it(`sends a message whose ${what} while it was being set aside`, async () => {
			const a = await arrange(w, { account: { passwordHash: undefined } });
			const savedMeanwhile: SendMessageContext = {
				...w.ctx,
				ports: {
					...w.repos,
					outboxMessage: Object.assign(Object.create(w.repos.outboxMessage), {
						updateIfUnchanged: async (
							...args: Parameters<
								typeof w.repos.outboxMessage.updateIfUnchanged
							>
						) => {
							if (args[2].status === OutboxMessageStatus.blocked) {
								await w.repos.account.update(a.accountId, saved);
							}
							return w.repos.outboxMessage.updateIfUnchanged(...args);
						},
					}),
				},
			};

			await handleSendMessage(a.event, savedMeanwhile, MAX_ATTEMPTS);

			assert.equal(w.requests.length, 1);
			assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		});
	}

	it("rethrows a transient refresh failure without flipping the account", async () => {
		const a = await arrange(w, { account: oauthAccount });

		await assert.rejects(
			() =>
				handleSendMessage(
					a.event,
					{
						...w.ctx,
						tokenService: {
							getAccessToken: async () => {
								throw new RefreshTokenError({ kind: "transient", code: "503" });
							},
						},
					},
					1,
				),
			/transient/,
		);
		assert.equal(
			(await accountRow(w, a)).connectionState,
			ConnectionState.Authenticated,
		);
	});

	it("flips an OAuth account to reauth_required on an SMTP auth refusal while resolving", async () => {
		const a = await arrange(w, { account: accountWhoseServerFilesACopy });

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				tokenService: {
					getAccessToken: async () => {
						throw new SmtpConnectionError("auth", "535 authentication failed");
					},
				},
			},
			1,
		);

		assert.deepEqual(w.requests, []);
		assert.equal((await accountRow(w, a)).connectionState, "reauth_required");
		await assertBlockedOnReauth(w, a);
	});

	it("sends on a later delivery when the server takes no login right now, and leaves the account signed in", async (t) => {
		const busy = await startFakeSmtp({
			authResponse: "454 4.7.0 Temporary authentication failure\r\n",
		});
		t.after(busy.close);
		const a = await arrange(w, { account: accountWhoseServerFilesACopy });

		await assert.rejects(
			() =>
				handleSendMessage(
					a.event,
					{ ...w.ctx, getSocket: socketTo(busy.port) },
					1,
				),
			SmtpConnectionError,
		);

		assert.deepEqual(busy.received, []);
		assert.equal(
			(await accountRow(w, a)).connectionState,
			ConnectionState.Authenticated,
		);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);

		await handleSendMessage(a.event, w.ctx, 2);
		await handleSendMessage(a.event, w.ctx, 3);

		assert.equal(mailsTaken(w), 1);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
	});

	it("rethrows a password account's SMTP auth refusal while resolving, leaving the account alone", async () => {
		const a = await arrange(w);

		await assert.rejects(
			() =>
				handleSendMessage(
					a.event,
					{
						...w.ctx,
						secrets: {
							...w.ctx.secrets,
							decrypt: async () => {
								throw new SmtpConnectionError(
									"auth",
									"535 authentication failed",
								);
							},
						},
					},
					1,
				),
			/535 authentication failed/,
		);
		assert.equal(
			(await accountRow(w, a)).connectionState,
			ConnectionState.Authenticated,
		);
	});

	it("flips an OAuth account to reauth_required when the server refuses its token, settling the row from `sending`", async () => {
		w.close();
		w = await openWorld({ authResponse: "535 5.7.8 Token rejected\r\n" });
		const a = await arrange(w, { account: accountWhoseServerFilesACopy });

		await handleSendMessage(a.event, w.ctx, 1);

		const account = await accountRow(w, a);
		assert.equal(account.connectionState, "reauth_required");
		assert.match(String(account.lastError), /Token rejected/);
		await assertBlockedOnReauth(w, a);
	});

	it("blocks the message when the server refuses a sign-in that this job renewed", async () => {
		w.close();
		w = await openWorld({ authResponse: "535 5.7.8 Token rejected\r\n" });
		const a = await arrange(w, { account: oauthAccount });

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				tokenService: {
					getAccessToken: async () => ({
						accessToken: "access-token",
						expiresAt: 0,
						grantedScopes: [],
						refreshToken: "renewed",
					}),
				},
			},
			1,
		);

		assert.equal(w.requests.length, 1);
		const account = await accountRow(w, a);
		assert.equal(account.connectionState, "reauth_required");
		assert.equal(account.oauthRefreshTokenHash, storedSecret("renewed"));
		await assertBlockedOnReauth(w, a);
	});

	it("flips the connection state before it settles the row", async () => {
		const a = await arrange(w, { account: oauthAccount });
		const writes: string[] = [];
		const account = Object.create(w.repos.account);
		account.updateSignIn = (
			...args: Parameters<typeof w.repos.account.updateSignIn>
		) => {
			if (args[2].connectionState) writes.push("connectionState");
			return w.repos.account.updateSignIn(...args);
		};
		const outboxMessage = Object.create(w.repos.outboxMessage);
		outboxMessage.updateIfUnchanged = (
			...args: Parameters<typeof w.repos.outboxMessage.updateIfUnchanged>
		) => {
			writes.push("outbox");
			return w.repos.outboxMessage.updateIfUnchanged(...args);
		};

		await handleSendMessage(
			a.event,
			{
				...w.ctx,
				ports: { ...w.repos, account, outboxMessage },
				tokenService: {
					getAccessToken: async () => {
						throw new RefreshTokenError({
							kind: "reauth-required",
							code: "invalid_grant",
						});
					},
				},
			},
			1,
		);

		// A settle that throws after the flip is redelivered into the fence, which
		// settles the row. The other order leaves the account unfenced, and the
		// settled row is outside the send fence so no redelivery gets back here.
		assert.deepEqual(writes, ["connectionState", "outbox"]);
	});

	it("leaves a row the user pulled back into the composer alone", async () => {
		const a = await arrange(w, {
			account: { connectionState: "reauth_required" },
			outbox: { status: OutboxMessageStatus.draft },
		});

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.draft);
		assert.equal(row.lastError, undefined);
	});
});

describe("handleSendMessage retry-budget exhaustion (issue #951)", () => {
	it("rethrows a password account's auth refusal below the budget, giving the row back to the queue", async () => {
		w.close();
		w = await openWorld({ authResponse: "535 5.7.8 Bad credentials\r\n" });
		const a = await arrange(w);

		await assert.rejects(
			() => handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS - 1),
			/authentication failed/,
		);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.queued);
	});

	it("settles a password account's exhausted auth refusal at `failed`", async () => {
		w.close();
		w = await openWorld({ authResponse: "535 5.7.8 Bad credentials\r\n" });
		const a = await arrange(w);

		await handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS);

		assert.equal(
			(await accountRow(w, a)).connectionState,
			ConnectionState.Authenticated,
		);
		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(
			row.lastError,
			"The mail server refused the sign-in. Check the password of this account in Settings, then send this message again. The server said: 535 5.7.8 Bad credentials",
		);
		assert.deepEqual(w.failures, ["auth"]);
	});

	it("keeps the server's words when it takes no sign-in right now", async () => {
		w.close();
		w = await openWorld({ authResponse: "454 4.7.0 Try later\r\n" });
		const a = await arrange(w);

		await handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS);

		assert.equal(
			(await outboxRow(w, a)).lastError,
			"The mail server can't take this message right now. Send it again later. The server said: 454 4.7.0 Try later",
		);
	});

	it("settles a refused connection at `failed` on the context's budget", async () => {
		const a = await arrange(w);

		await handleSendMessage(
			a.event,
			{ ...w.ctx, getSocket: socketTo(await closedPort()), maxAttempts: 1 },
			1,
		);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(
			row.lastError,
			"Remit couldn't connect to the mail server. Send this message again later.",
		);
		assert.deepEqual(w.failures, ["network"]);
	});

	it("settles at `failed` at once without the STARTTLS an account needs, and sends once on Retry", async () => {
		const a = await arrange(w, { account: { smtpStartTls: true } });

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.match(String(row.lastError), /doesn't offer STARTTLS/);
		assert.deepEqual([w.smtp.authCommands, mailsTaken(w)], [[], 0]);

		await w.repos.account.update(a.accountId, { smtpStartTls: false });
		await w.repos.outboxMessage.update(a.accountConfigId, a.outboxMessageId, {
			status: OutboxMessageStatus.queued,
		});
		await handleSendMessage(a.event, w.ctx, 1);
		await handleSendMessage(a.event, w.ctx, 2);
		assert.equal((await outboxRow(w, a)).status, OutboxMessageStatus.sent);
		assert.equal(mailsTaken(w), 1);
	});

	it("retries a connection the server drops before DATA, then settles it `failed`", async () => {
		w.close();
		w = await openWorld({ dropBeforeGreeting: true });
		const a = await arrange(w);

		await assert.rejects(
			() => handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS - 1),
			SmtpConnectionError,
		);
		await handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(w.smtp.received.length, 0);
		assert.deepEqual(w.failures, ["network"]);
	});

	it("settles a connection the server closes after DATA at `unfiled`, sending once", async () => {
		w.close();
		w = await openWorld({ dropAfterData: true });
		const a = await arrange(w);

		await handleSendMessage(a.event, w.ctx, 1);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.unfiled);
		assert.match(String(row.lastError), /may already have been delivered/);
		assert.equal(mailsTaken(w), 1);
		assert.deepEqual(w.failures, ["network"]);
	});

	it("settles an exhausted transient SMTP refusal at `failed` instead of leaving it `queued` forever", async () => {
		w.close();
		w = await openWorld({ dataFinalResponse: "451 4.3.0 Try later\r\n" });
		const a = await arrange(w);

		await handleSendMessage(a.event, w.ctx, MAX_ATTEMPTS);

		const row = await outboxRow(w, a);
		assert.equal(row.status, OutboxMessageStatus.failed);
		assert.equal(
			row.lastError,
			"The mail server can't take this message right now. Send it again later. The server said: 451 4.3.0 Try later",
		);
		assert.equal(row.lastSmtpCode, 451);
		assert.deepEqual(w.failures, ["other"]);
	});
});
