import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	IMailboxRepository,
	IMailboxSpecialUseRepository,
} from "@remit/data-ports";
import { deriveMessageId, deriveThreadId } from "@remit/data-ports/id";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	savedAccount,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { MessageSyncService, SyncWarningService } from "@remit/mailbox-service";
import type { ImapMessage } from "@remit/mailbox-service/types";

const ACCOUNT = "acct-1";
const CONFIG = "cfg-1";
const ROLES = {
	junkMailboxId: null,
	trashMailboxId: null,
	configJunkRoles: { junkMailboxIds: [], trashMailboxIds: [] },
	foldersAreLabels: false,
};

const message = (
	uid: number,
	messageId: string,
	inReplyTo: string,
	references?: string[],
): ImapMessage =>
	({
		uid,
		seq: uid,
		size: 100,
		internalDate: new Date(uid * 1000),
		flags: [],
		references,
		envelope: {
			date: new Date(uid * 1000).toISOString(),
			messageId,
			subject: `Subject ${uid}`,
			from: [{ name: "Sender", mailbox: "sender", host: "example.com" }],
			sender: [],
			replyTo: [],
			to: [],
			cc: [],
			bcc: [],
			inReplyTo,
		},
	}) as unknown as ImapMessage;

const PARENT = message(1, "<p@example.com>", "<a@example.com>", [
	"<a@example.com>",
]);
const REPLY = message(2, "<r@example.com>", "<p@example.com>");

const syncInOrder = async (
	messages: ImapMessage[],
): Promise<{ threadIds: (messageId: string) => string[] }> => {
	const { db, sqlite, immediate } = createShippedSqliteDb();
	const repos = createSqliteRepositories(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const folder = await repos.mailbox.create({
		accountId: await savedAccount(db, ACCOUNT, CONFIG),
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath: "INBOX",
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
	});
	assert.equal(folder.outcome, "Created");
	const service = new MessageSyncService(
		{} as never,
		{} as IMailboxRepository,
		{} as IMailboxSpecialUseRepository,
		repos.message,
		repos.envelope,
		repos.address,
		repos.threadMessage,
		new SyncWarningService(repos.syncWarning),
		{} as never,
		async () => {},
	);
	const save = (
		service as unknown as {
			saveMessage: (...args: unknown[]) => Promise<boolean>;
		}
	).saveMessage.bind(service);
	for (const [i, msg] of messages.entries()) {
		const saved = await save(
			{
				mailbox: folder.mailbox,
				accountId: ACCOUNT,
				accountConfigId: CONFIG,
				roles: ROLES,
			},
			msg,
			deriveMessageId(ACCOUNT, msg.envelope?.messageId ?? ""),
			{ kind: messages.indexOf(msg) === i ? "Create" : "Keep" },
		);
		assert.equal(saved, true);
	}
	return {
		threadIds: (messageIdHeader) =>
			(
				sqlite
					.prepare(
						"SELECT thread_id FROM thread_message WHERE message_id_header = ?",
					)
					.all(messageIdHeader) as { thread_id: string }[]
			).map((row) => row.thread_id),
	};
};

describe("a reply naming only its parent, which is itself a reply", () => {
	const rootThread = deriveThreadId(CONFIG, "<a@example.com>");

	it("joins the root's thread when the parent synced first", async () => {
		const { threadIds } = await syncInOrder([PARENT, REPLY]);
		assert.deepEqual(threadIds("<r@example.com>"), [rootThread]);
	});

	it("joins the root's thread when it synced before its parent, and stays there on a re-save", async () => {
		const { threadIds } = await syncInOrder([REPLY, PARENT, REPLY]);
		assert.deepEqual(threadIds("<r@example.com>"), [rootThread]);
		assert.deepEqual(threadIds("<p@example.com>"), [rootThread]);
	});
});
