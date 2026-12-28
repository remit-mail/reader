import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	_resetForTest,
	type RemitClient,
	setClient,
} from "@remit/backend/client";
import { createRemitClient } from "@remit/backend/create-remit-client";
import { handlers } from "@remit/backend/handlers";
import { buildSharedDeps } from "@remit/backend/shared-deps";
import type {
	AccountItem,
	CreateAccountInput,
	MailboxItem,
	MailboxSpecialUseValue,
	MessageItem,
	OutboxMessageItem,
} from "@remit/data-ports";
import { composeSettingName } from "@remit/data-ports/account-settings";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import {
	AccountAuthType,
	ConnectionState,
	MailboxCursorState,
} from "@remit/domain-enums";
import {
	createSqliteRepositories,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	sqliteDatabasePathsFromEnv,
} from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import {
	applyMigration,
	createShippedSqliteFiles,
} from "@remit/drizzle-service/test-sqlite";
import type { Logger } from "@remit/logger";
import type { ProviderList } from "@remit/mail-oauth-service";
import { madeUpProvider } from "@remit/mail-oauth-service/test-helpers/made-up-provider";
import {
	eml,
	FakeImapServer,
} from "@remit/mailbox-service/test-helpers/fake-imap";
import { serializeEncryptedPayload } from "@remit/secrets-service";
import { createStorageService } from "@remit/storage-service/s3";
import { createConnectionPool } from "../connection-pool.js";
import type { ConnectionScope } from "../connection-scope.js";
import type { ProcessContext } from "../context.js";
import { handleEraseMail } from "../handlers/erase-mail.js";
import { handleMoveMail } from "../handlers/move-mail.js";
import { syncMessages } from "../handlers/sync-messages.js";
import type { WorkerQueues } from "../queues.js";
import { processContext, recordingMetrics } from "./process-context.js";
import { workerQueuesOn } from "./worker-queues.js";

export interface LogLine {
	level: string;
	fields: Record<string, unknown>;
}

export const capturingLogger = (lines: LogLine[]): Logger => {
	const at =
		(level: string) =>
		(fields: Record<string, unknown>): void => {
			lines.push({ level, fields });
		};
	const log = {
		info: at("info"),
		warn: at("warn"),
		error: at("error"),
		debug: at("debug"),
		fatal: at("fatal"),
		trace: at("trace"),
		child: () => log,
	} as unknown as Logger;
	return log;
};

/** A message the way a correspondent sends one, naming it by its Message-ID. */
export const mail = (messageIdHeader: string, subject = "test"): Buffer =>
	eml({
		"Message-ID": messageIdHeader,
		From: "Friend <friend@example.com>",
		To: "Person <person@example.com>",
		Date: "Tue, 14 Nov 2023 22:13:20 +0000",
		Subject: subject,
		"Content-Type": "text/plain; charset=utf-8",
	});

/**
 * A message from a sender that gives it no Message-ID. Two bodies of one length
 * make two mails that only their content tells apart.
 */
export const unnamedMail = (body = "the one"): Buffer =>
	eml(
		{
			From: "Friend <friend@example.com>",
			To: "Person <person@example.com>",
			Date: "Tue, 14 Nov 2023 22:13:20 +0000",
			Subject: "test",
		},
		body,
	);

export interface FolderOptions {
	/** The special use that the server says it has. */
	flag?: MailboxSpecialUseValue;
	specialUse?: MailboxSpecialUseValue;
	uidValidity?: number;
	cursorState?: MailboxItem["cursorState"];
}

export interface SeededMessage {
	messageId: string;
	uid: number;
	messageIdHeader: string;
	threadMessageId: string;
}

/**
 * One SQLite store per test file, over the shipped migrations, composed from
 * the backend's SQLite repositories over filesystem storage — every
 * repository and service a handler reaches is the one a self-host process
 * runs. Each `world()` is a fresh account on it, with its own in-memory mail
 * server at the IMAP port, and a message reaches the store the way mail does:
 * delivered to the server, then synced.
 */
export const openStore = async (
	providers: ProviderList = async () => [{ provider: madeUpProvider() }],
): Promise<{
	client: RemitClient;
	world: (
		accountConfigId?: string,
		account?: Partial<CreateAccountInput>,
	) => Promise<World>;
	runMigration: (set: "app" | "mail", name: string) => void;
	close: () => void;
}> => {
	const directory = mkdtempSync(join(tmpdir(), "imap-worker-world-"));
	const files = createShippedSqliteFiles(directory);
	delete process.env.S3_BUCKET_NAME;
	process.env.STORAGE_LOCAL_PATH = join(directory, "storage");
	process.env.BETTER_AUTH_URL = "https://mail.example.com";
	process.env.BETTER_AUTH_SECRET = "a-signing-secret-of-at-least-32-characters";
	_resetForTest();
	const storage = createStorageService();
	const repositories = createSqliteRepositories(
		await openSqliteDatabases(sqliteDatabasePathsFromEnv()),
		NODE_SQLITE_LIMITS,
		{ storage },
	);
	const queuesOn = (queue: RecordingQueue) => ({
		sync: queue.fifo,
		accountFanout: queue,
		smtp: queue,
		messageManagement: queue,
		body: queue,
		calendar: queue,
	});
	const shared = {
		...buildSharedDeps(
			queuesOn(recordingQueue()),
			[{ name: "Inline", thresholds: { state: "Unset" } }],
			providers,
		),
		storage,
	};
	const clientOn = (queue: RecordingQueue): RemitClient =>
		createRemitClient({ repositories, ...shared, queues: queuesOn(queue) });
	const client = clientOn(recordingQueue());
	setClient(client);
	return {
		client,
		world: (accountConfigId = `cfg-${randomUUID()}`, account = {}) => {
			const queue = recordingQueue();
			const worldClient = clientOn(queue);
			setClient(worldClient);
			return createWorld(worldClient, queue, accountConfigId, account);
		},
		runMigration: (set, name) => {
			const database = openSqlite({ filename: files[set], mode: "open" });
			applyMigration(database, set, name);
			database.close();
		},
		close: () => {
			_resetForTest();
			rmSync(directory, { recursive: true, force: true });
		},
	};
};

export interface World {
	client: RemitClient;
	imap: FakeImapServer;
	account: AccountItem;
	logs: LogLine[];
	log: Logger;
	folder: (path: string, options?: FolderOptions) => Promise<MailboxItem>;
	/** A folder of a second account on this world's account config. */
	siblingFolder: (path: string) => Promise<MailboxItem>;
	message: (
		mailbox: MailboxItem,
		options?: { messageIdHeader?: string; internalDate?: Date },
	) => Promise<SeededMessage>;
	/** A message without a Message-ID, synced and with its body stored. */
	unnamedMessage: (
		mailbox: MailboxItem,
		body?: string,
	) => Promise<SeededMessage>;
	/** One SYNC_MESSAGES round of a folder. */
	sync: (mailboxId: string) => Promise<void>;
	/** Runs the folder rounds that wait in the queue, and those that they ask for. */
	syncQueued: () => Promise<void>;
	/** Runs the moves and erases that wait in the queue now, once each. */
	runChanges: (overrides?: Partial<ProcessContext>) => Promise<void>;
	row: (messageId: string) => Promise<MessageItem | undefined>;
	threadRows: (
		messageId: string,
	) => Promise<Array<{ mailboxId: string; uid?: number; isDeleted: boolean }>>;
	queued: () => Array<Record<string, unknown>>;
	/** `lastChangeUndoneAt` in the sync status. */
	undoneAt: () => Promise<number | undefined>;
	/** Whether a change was not made, which ends a running organize job. */
	isRefused: () => Promise<boolean>;
	refuseSends: (error: Error | undefined) => void;
	queue: RecordingQueue;
	queues: WorkerQueues;
	draft: (
		attachment?: Buffer,
	) => Promise<{ outbox: OutboxMessageItem; attachmentId?: string }>;
	scope: () => ConnectionScope;
	ctx: (overrides?: Partial<ProcessContext>) => ProcessContext;
	connectVia: (scope: () => ConnectionScope) => ProcessContext["pool"];
}

const createWorld = async (
	client: RemitClient,
	queue: RecordingQueue,
	accountConfigId: string,
	overrides: Partial<CreateAccountInput>,
): Promise<World> => {
	const imap = new FakeImapServer();
	const logs: LogLine[] = [];
	const password = await client.secrets.encrypt("app-password");
	const [existing] = await client.accountConfig.get([accountConfigId]);
	if (!existing) {
		await client.accountConfig.create({ accountConfigId, userId: "user-1" });
	}
	const account = await client.account.create({
		accountConfigId,
		username: "person@example.com",
		email: "person@example.com",
		authType: AccountAuthType.Password,
		passwordHash: JSON.stringify(serializeEncryptedPayload(password)),
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
		...overrides,
	});
	imap.host = account.imapHost;

	const folder = async (
		path: string,
		options: FolderOptions = {},
	): Promise<MailboxItem> => {
		const uidValidity = options.uidValidity ?? 1;
		imap.addFolder(path, {
			uidValidity,
			attributes: options.flag && [`\\${options.flag}`],
		});
		const created = await client.mailbox.create({
			accountId: account.accountId,
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: path,
			uidValidity,
			uidNext: 1,
			highestModseq: "0",
			messageCount: 0,
			unseenCount: 0,
			deletedCount: 0,
			totalSize: 0,
			lastSyncUid: 0,
			highWaterMarkUid: 0,
			lastMessageSyncAt: 0,
			statusRefused: false,
			syncStatus: "synced",
			specialUse: options.flag && [options.flag],
		});
		if (created.outcome !== "Created") {
			throw new Error(`${path} could not be created: ${created.outcome}`);
		}
		const mailbox = created.mailbox;
		if (options.specialUse) {
			await client.mailboxSpecialUse.create(
				mailbox.mailboxId,
				options.specialUse,
			);
		}
		if (
			options.cursorState &&
			options.cursorState !== MailboxCursorState.normal
		) {
			await client.mailbox.update(account.accountId, mailbox.mailboxId, {
				cursorState: options.cursorState,
			});
			return client.mailbox.get(account.accountId, mailbox.mailboxId);
		}
		return mailbox;
	};

	const siblingFolder = async (path: string): Promise<MailboxItem> => {
		const sibling = await client.account.create({
			accountConfigId,
			username: "person-too@example.com",
			email: "person-too@example.com",
			authType: AccountAuthType.Password,
			passwordHash: JSON.stringify(serializeEncryptedPayload(password)),
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: ConnectionState.Authenticated,
		});
		const created = await client.mailbox.create({
			accountId: sibling.accountId,
			namespacePrefix: "",
			hierarchyDelimiter: "/",
			fullPath: path,
			uidValidity: 1,
			uidNext: 1,
			highestModseq: "0",
			messageCount: 0,
			unseenCount: 0,
			deletedCount: 0,
			totalSize: 0,
			lastSyncUid: 0,
			highWaterMarkUid: 0,
			lastMessageSyncAt: 0,
			statusRefused: false,
			syncStatus: "synced",
		});
		if (created.outcome !== "Created") {
			throw new Error(`${path} could not be created: ${created.outcome}`);
		}
		return created.mailbox;
	};

	const message: World["message"] = (mailbox, options = {}) => {
		const messageIdHeader =
			options.messageIdHeader ?? `<${randomUUID()}@example.com>`;
		return arrive(mailbox, mail(messageIdHeader), {
			messageIdHeader,
			internalDate: options.internalDate,
		});
	};

	const unnamedMessage: World["unnamedMessage"] = async (mailbox, body) => {
		const raw = unnamedMail(body);
		const seeded = await arrive(mailbox, raw, { messageIdHeader: "" });
		const stored = await client.storage.storeMessageBody({
			accountConfigId,
			accountId: account.accountId,
			messageId: seeded.messageId,
			content: raw,
		});
		await client.message.update(seeded.messageId, {
			bodyStorageKey: stored.uri,
		});
		return seeded;
	};

	const arrive = async (
		mailbox: MailboxItem,
		raw: Buffer,
		{
			messageIdHeader,
			internalDate,
		}: { messageIdHeader: string; internalDate?: Date },
	): Promise<SeededMessage> => {
		const uid = imap.deliver(mailbox.fullPath, raw, { internalDate });
		const baseline = {
			connections: imap.connections,
			commands: imap.log.length,
		};
		await sync(mailbox.mailboxId);
		imap.connections = baseline.connections;
		imap.log.length = baseline.commands;
		const synced = (
			await client.message.listAllByMailbox(mailbox.mailboxId)
		).find((row) => row.uid === uid);
		if (!synced)
			throw new Error(`uid ${uid} in ${mailbox.fullPath} did not sync`);
		const [threadMessage] = await client.threadMessage.findAllByMessageId(
			accountConfigId,
			synced.messageId,
		);
		if (!threadMessage)
			throw new Error(`uid ${uid} synced without a listing row`);
		return {
			messageId: synced.messageId,
			uid,
			messageIdHeader,
			threadMessageId: threadMessage.threadMessageId,
		};
	};

	const sync = (mailboxId: string): Promise<void> =>
		syncMessages(
			{
				type: "SYNC_MESSAGES",
				eventId: `sync-${mailboxId}`,
				timestamp: Date.now(),
				accountId: account.accountId,
				mailboxId,
			},
			ctx({ log: capturingLogger([]) }),
		);

	const syncQueued = async (): Promise<void> => {
		const next = () =>
			queue.sent.findIndex(({ body }) => body.type === "SYNC_MESSAGES");
		for (let ran = 0, at = next(); at !== -1; ran += 1, at = next()) {
			assert.ok(ran < 100, "the rounds keep asking for each other");
			const [{ body }] = queue.sent.splice(at, 1);
			await syncMessages(body as never, ctx({ log: capturingLogger([]) }));
		}
	};

	const runChanges = async (overrides?: Partial<ProcessContext>) => {
		const waiting = Map.groupBy(queue.sent, ({ body }) => String(body.type));
		const moves = waiting.get("MOVE_MAIL") ?? [];
		const erases = waiting.get("ERASE_MAIL") ?? [];
		const isLeft = (sent: (typeof moves)[number]) =>
			!moves.includes(sent) && !erases.includes(sent);
		queue.sent.splice(0, queue.sent.length, ...queue.sent.filter(isLeft));
		for (const { body } of moves) {
			await handleMoveMail(body as never, ctx(overrides), 1);
		}
		for (const { body } of erases) {
			await handleEraseMail(body as never, ctx(overrides), 1);
		}
	};

	const row = async (messageId: string): Promise<MessageItem | undefined> =>
		(await client.message.get([messageId]))[0];

	const threadRows = async (messageId: string) =>
		(
			await client.threadMessage.findAllByMessageId(accountConfigId, messageId)
		).map((tm) => ({
			mailboxId: tm.mailboxId,
			isDeleted: tm.isDeleted,
		}));

	const queued = (): Array<Record<string, unknown>> =>
		queue.sent.map((event) => event.body);

	const undoneAt = async (): Promise<number | undefined> => {
		const status = (await handlers.SyncOperations_getSyncStatus(
			{
				request: { params: { accountId: account.accountId } },
			} as never,
			{ client, identity: { accountConfigId } } as never,
		)) as { lastChangeUndoneAt?: number };
		return status.lastChangeUndoneAt;
	};

	const isRefused = async (): Promise<boolean> =>
		(await client.accountSetting.get(
			accountConfigId,
			composeSettingName("LastChangeRefusedAt", account.accountId),
		)) !== null;

	const refuseSends = (error: Error | undefined): void => {
		queue.answer(async () => {
			if (error) throw error;
			return {};
		});
	};

	const draft = async (
		attachment?: Buffer,
	): Promise<{ outbox: OutboxMessageItem; attachmentId?: string }> => {
		const outbox = await client.outboxQueue.createDraft({
			accountId: account.accountId,
			accountConfigId,
			fromAddress: "person@example.com",
			fromName: "Person",
			toAddresses: ["friend@example.com"],
			subject: "Quarterly numbers",
			textBody: "See you Thursday.",
		});
		if (!attachment) return { outbox };
		const minted = await client.outboxAttachment.mint({
			accountConfigId,
			outboxMessageId: outbox.outboxMessageId,
			filename: "numbers.csv",
			contentType: "text/csv",
			sizeBytes: attachment.length,
		});
		if (minted.outcome !== "Minted") throw new Error("the upload was refused");
		const attachmentId = minted.reservation.outboxAttachmentId;
		await client.storage.storeOutboxAttachment({
			accountConfigId,
			accountId: account.accountId,
			outboxMessageId: outbox.outboxMessageId,
			outboxAttachmentId: attachmentId,
			content: attachment,
		});
		const completed = await client.outboxAttachment.complete({
			accountConfigId,
			outboxMessageId: outbox.outboxMessageId,
			outboxAttachmentId: attachmentId,
		});
		assert.equal(completed.outcome, "Completed");
		return { outbox, attachmentId };
	};

	const scope = (): ConnectionScope => {
		let open: ReturnType<FakeImapServer["connection"]> | undefined;
		return {
			getConnection: async () => {
				open ??= imap.connection();
				return open;
			},
			disconnect: async () => {
				open = undefined;
			},
		};
	};

	const connectVia = (connect: () => ConnectionScope) =>
		createConnectionPool({ size: 2, overflow: "Open" }, connect);

	const ctx = (overrides: Partial<ProcessContext> = {}): ProcessContext =>
		processContext({
			client,
			queues: workerQueuesOn(queue),
			pool: connectVia(scope),
			metrics: recordingMetrics(),
			log: capturingLogger(logs),
			...overrides,
		});

	return {
		client,
		imap,
		account,
		logs,
		log: capturingLogger(logs),
		folder,
		siblingFolder,
		message,
		unnamedMessage,
		sync,
		syncQueued,
		runChanges,
		row,
		threadRows,
		queued,
		undoneAt,
		isRefused,
		refuseSends,
		queue,
		queues: workerQueuesOn(queue),
		draft,
		scope,
		ctx,
		connectVia,
	};
};
