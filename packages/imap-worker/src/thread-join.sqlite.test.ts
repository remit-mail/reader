import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	IMailboxRepository,
	IMailboxSpecialUseRepository,
	MailboxItem,
} from "@remit/data-ports";
import { deriveMessageId, deriveThreadId } from "@remit/data-ports/id";
import {
	createSqliteRepositories,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import { MessageSyncService, SyncWarningService } from "@remit/mailbox-service";
import type { ImapMessage } from "@remit/mailbox-service/types";

const ACCOUNT = "acct-1";
const CONFIG = "cfg-1";
const MAILBOX = { mailboxId: "mbx-1", fullPath: "INBOX" } as MailboxItem;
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
				mailbox: MAILBOX,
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
