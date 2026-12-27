import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AccountItem,
	CreateMessageInput,
	CreateThreadMessageInput,
	MailboxItem,
	MailboxSpecialUseValue,
	MessageItem,
	ThreadMessageItem,
} from "@remit/data-ports";
import { DEFAULT_SPAM_PIPELINE } from "@remit/data-ports";
import { base36uuid } from "@remit/data-ports/id";
import {
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
} from "@remit/drizzle-service";
import { openSqlite } from "@remit/drizzle-service/sqlite";
import {
	applyMigration,
	applyShippedMigrations,
} from "@remit/drizzle-service/test-sqlite";
import type { ProviderList } from "@remit/mail-oauth-service";
import type { StorageService } from "@remit/storage-service";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";
import { type MoveMails, moveMails } from "../change-mail.js";
import { MessageSyncService } from "../message-sync.js";
import type { SpamConfig } from "../spam/index.js";
import { RescanService } from "../spam/rescan.js";
import { SyncWarningService } from "../sync-warning.js";
import { classifierSecrets } from "./classifier-stub.js";
import type { FakeImapServer } from "./fake-imap.js";

export {
	failingQueue,
	type RecordedMessage,
	type RecordingQueue,
	recordingQueue,
} from "@remit/data-ports/recording-queue";

import type { ImapBodyStructure } from "../types.js";

const UPLOAD_URLS = {
	origin: "https://reader.test",
	signingSecret: "test-signing-secret",
};

/**
 * The store the app opens: the committed migrations applied to a file, then
 * that file opened the way the app opens it — as the app, mail and search
 * database at once — with every repo the app composes.
 * Storage made from it lives in the same directory and goes with it.
 */
let migrated: string | undefined;

const migratedTemplate = (): string => {
	if (migrated) return migrated;
	const dir = mkdtempSync(join(tmpdir(), "mbx-template-"));
	const filename = join(dir, "template.sqlite");
	const migrating = openSqlite({
		filename,
		mode: "create",
		synchronous: "OFF",
	});
	applyShippedMigrations(migrating);
	migrating.close();
	process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
	migrated = filename;
	return filename;
};

/** Opens these databases, or without them new ones that are empty. */
export const openStore = async (
	opened?: Parameters<typeof openSqliteDatabases>[0],
) => {
	const dir = mkdtempSync(join(tmpdir(), "mbx-store-"));
	const filename = join(dir, "store.sqlite");
	if (!opened) copyFileSync(migratedTemplate(), filename);
	const { close, ...databases } = await openSqliteDatabases(
		opened ?? { app: filename, mail: filename, search: filename },
	);
	let storages = 0;
	return {
		...createSqliteRepositories(
			databases,
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		),
		/** Runs one migration of the mail database on the rows that are stored now. */
		runMailMigration: (name: string): void => {
			const mail = openSqlite({
				filename: opened?.mail ?? filename,
				mode: "open",
			});
			applyMigration(mail, "mail", name);
			mail.close();
		},
		storage: (): StorageService =>
			createFilesystemStorageService(
				join(dir, `storage-${++storages}`),
				UPLOAD_URLS,
			),
		brokenStorage: (): StorageService => {
			const root = join(dir, `broken-${++storages}`);
			writeFileSync(root, "");
			return createFilesystemStorageService(root);
		},
		close: async () => {
			await close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
};

export type Store = Awaited<ReturnType<typeof openStore>>;

export const seedAccount = async (
	store: Store,
	overrides: Partial<AccountItem> = {},
): Promise<AccountItem> => {
	const config = await store.accountConfig.create({
		accountConfigId: overrides.accountConfigId,
		userId: "user-1",
		name: "Me",
	});
	return store.account.create({
		username: "me@example.com",
		email: "me@example.com",
		authType: AccountAuthType.Password,
		passwordHash: '{"ciphertext":"x"}',
		imapHost: "imap.example.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
		...overrides,
		accountConfigId: config.accountConfigId,
	});
};

export const seedMailbox = async (
	store: Store,
	account: Pick<AccountItem, "accountId">,
	fullPath: string,
	options: {
		specialUse?: MailboxSpecialUseValue;
		overrides?: Partial<MailboxItem>;
	} = {},
): Promise<MailboxItem> => {
	const created = await store.mailbox.create({
		accountId: account.accountId,
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath,
		uidValidity: 7,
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
		...(options.specialUse ? { specialUse: [options.specialUse] } : {}),
		...options.overrides,
	});
	if (created.outcome !== "Created") {
		throw new Error(`${fullPath} already exists`);
	}
	if (options.specialUse) {
		await store.mailboxSpecialUse.create(
			created.mailbox.mailboxId,
			options.specialUse,
		);
	}
	return created.mailbox;
};

export interface SeededMessage {
	message: MessageItem;
	threadMessage: ThreadMessageItem;
}

export const seedMessage = async (
	store: Store,
	account: Pick<AccountItem, "accountConfigId">,
	mailbox: Pick<MailboxItem, "mailboxId">,
	uid: number,
	overrides: {
		message?: Partial<CreateMessageInput>;
		threadMessage?: Partial<CreateThreadMessageInput>;
	} = {},
): Promise<SeededMessage> => {
	const messageId = overrides.message?.messageId ?? base36uuid();
	const message = await store.message.create({
		messageId,
		mailboxId: mailbox.mailboxId,
		uid,
		sequenceNumber: uid,
		rfc822Size: 100,
		internalDate: 1_700_000_000_000 + uid,
		status: "active",
		syncStatus: "synced",
		...overrides.message,
	});
	const threadMessage = await store.threadMessage.create({
		accountConfigId: account.accountConfigId,
		threadId: messageId,
		messageId,
		mailboxId: message.mailboxId,
		uid: message.uid,
		referenceOrder: 0,
		internalDate: message.internalDate,
		sentDate: message.internalDate,
		isRead: false,
		isDeleted: false,
		hasAttachment: false,
		hasStars: false,
		...overrides.threadMessage,
	});
	return { message, threadMessage };
};

/** `moveMails` as the client has it. */
export const moverFor =
	(
		store: Pick<Store, "message" | "mailbox">,
		queue: Pick<RecordingQueue, "fifo"> = recordingQueue(),
	): MoveMails =>
	(...move) =>
		moveMails(
			{ message: store.message, mailbox: store.mailbox, queue: queue.fifo },
			...move,
		);

/** The mail, with the folder that lists it. */
export const listedMail = async (
	store: Store,
	messageId: string,
): Promise<MessageItem> => {
	const [place] = await store.message.placesOf([messageId]);
	const row = await store.message.get(messageId);
	return { ...row, mailboxId: place?.listedIn ?? row.mailboxId };
};

/** What the job of a move writes once the server has the mail in the folder that lists it. */
export const settleMove = async (
	store: Store,
	messageId: string,
	uid?: number,
): Promise<void> => {
	const [place] = await store.message.placesOf([messageId]);
	await store.message.saveMoved(messageId, place, {
		mailboxId: place.listedIn,
		uid: uid ?? place.uid + 100,
	});
};

export const silentLog = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

/** The inline judge with unset thresholds and an RDAP that never answers. */
export const spamConfigFor = (
	store: Pick<
		Store,
		| "domainRegistration"
		| "account"
		| "accountSetting"
		| "label"
		| "messageLabel"
	>,
): SpamConfig => ({
	spamPipeline: DEFAULT_SPAM_PIPELINE,
	domainRegistration: store.domainRegistration,
	rdap: { lookup: async () => undefined },
	accountService: store.account,
	providers: async () => [],
	accountSetting: store.accountSetting,
	labelService: store.label,
	messageLabelService: store.messageLabel,
	logger: silentLog,
});

/** Rescan over the store, its classifier keyed with the classifier stub's secrets. */
export const rescanServiceFor = (
	store: Store,
	storage: StorageService,
	queue: RecordingQueue,
	spam: SpamConfig = spamConfigFor(store),
	providers: ProviderList = async () => [],
): RescanService =>
	new RescanService({
		message: store.message,
		messageFlag: store.messageFlag,
		messageLabel: store.messageLabel,
		mailbox: store.mailbox,
		address: store.address,
		threadMessage: store.threadMessage,
		storage,
		spam,
		classifier: {
			account: store.account,
			providers,
			accountSetting: store.accountSetting,
			secrets: classifierSecrets,
			labelService: store.label,
			messageLabelService: store.messageLabel,
			logger: silentLog,
		},
		placement: {
			mailboxSpecialUseService: store.mailboxSpecialUse,
			moveMails: moverFor(store, queue),
			junkRescueService: store.junkRescue,
			log: silentLog,
		},
	});

export const syncFolder = async (
	store: Store,
	account: Pick<AccountItem, "accountId" | "accountConfigId">,
	mailbox: Pick<MailboxItem, "mailboxId">,
	imap: FakeImapServer,
	storage: StorageService = store.storage(),
): Promise<string[]> => {
	const connection = imap.connection();
	const service = new MessageSyncService(
		connection,
		store.mailbox,
		store.mailboxSpecialUse,
		store.message,
		store.address,
		store.threadMessage,
		new SyncWarningService(store.syncWarning),
		storage,
		async () => {},
		silentLog,
		store.flagPush,
		store.messageFlag,
	);
	const synced: string[] = [];
	for (;;) {
		const result = await service.syncMessages(
			mailbox.mailboxId,
			account.accountId,
			account.accountConfigId,
			async () => {},
		);
		synced.push(...result.syncedMessageIds);
		if (!result.hasMore) return synced;
	}
};

export const messageAtUid = async (
	store: Store,
	mailbox: Pick<MailboxItem, "mailboxId">,
	uid: number,
): Promise<MessageItem> => {
	const found = (await store.message.listAllByMailbox(mailbox.mailboxId)).find(
		(message) => message.uid === uid,
	);
	if (!found) throw new Error(`no message at uid ${uid}`);
	return found;
};

export const arriveAt = async (
	store: Store,
	imap: FakeImapServer,
	account: Pick<AccountItem, "accountId" | "accountConfigId">,
	mailbox: Pick<MailboxItem, "mailboxId" | "fullPath">,
	raw: Buffer,
	bodyStructure?: ImapBodyStructure,
): Promise<string> => {
	const uid = imap.deliver(mailbox.fullPath, raw, { bodyStructure });
	await syncFolder(store, account, mailbox, imap);
	return (await messageAtUid(store, mailbox, uid)).messageId;
};

export const storeBody = async (
	store: Store,
	storage: StorageService,
	account: Pick<AccountItem, "accountId" | "accountConfigId">,
	messageId: string,
	raw: Buffer,
): Promise<void> => {
	const ref = await storage.storeMessageBody({
		accountConfigId: account.accountConfigId,
		accountId: account.accountId,
		messageId,
		content: raw,
	});
	await store.message.update(messageId, { bodyStorageKey: ref.uri });
};

/**
 * Another writer landing between a service's read and its write: `action` runs,
 * for real, the next time `method` is called on `target`, and the call then
 * proceeds as normal.
 */
export const beforeNext = <T extends object, K extends keyof T>(
	target: T,
	method: K,
	action: () => Promise<unknown>,
): void => {
	const original = target[method] as unknown as (...args: unknown[]) => unknown;
	let pending = true;
	target[method] = (async (...args: unknown[]) => {
		if (pending) {
			pending = false;
			await action();
		}
		return original.apply(target, args);
	}) as T[K];
};
