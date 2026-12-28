import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { CreateMessageInput } from "@remit/data-ports";
import { SyncWarningStage } from "@remit/domain-enums";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import type { Db } from "../db.js";
import {
	createSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { createTestDb, randomId } from "../test-db.js";
import { savedAccount, sharedDatabases } from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { mailboxCreated } from "./test-helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNT = { accountConfigId: "cfg-without-text", accountId: "ours" };

let repos: SqliteRepositories;
let db: Db;
let close: () => Promise<void>;

before(async () => {
	const opened = await createTestDb();
	close = opened.close;
	db = opened.db;
	repos = createSqliteRepositories(
		sharedDatabases(opened),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
});

after(() => close());

const folder = async (
	fullPath: string,
	accountId = ACCOUNT.accountId,
): Promise<string> => {
	const { mailboxId } = mailboxCreated(
		await repos.mailbox.create({
			accountId: await savedAccount(db, accountId),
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
			syncStatus: "synced",
		}),
	);
	return mailboxId;
};

const mail = async (
	mailboxId: string,
	uid: number,
	overrides: Partial<CreateMessageInput> = {},
): Promise<string> => {
	const messageId = randomId();
	await repos.message.create({
		messageId,
		mailboxId,
		uid,
		sequenceNumber: uid,
		rfc822Size: 100,
		internalDate: 1,
		status: "active",
		syncStatus: "synced",
		...overrides,
	});
	return messageId;
};

test("listWithoutText gives the mail of the account that can be asked for now", async () => {
	const inbox = await folder("INBOX");
	const rebuilding = await folder("Rebuilding");
	const refused = await folder("Refused");
	const leaving = await folder("Leaving");
	const { accountId } = ACCOUNT;
	await repos.mailbox.update(accountId, rebuilding, {
		cursorState: "rebuilding",
	});
	await repos.mailbox.update(accountId, refused, { statusRefused: true });
	await repos.mailbox.transition(accountId, leaving, {
		from: ["synced"],
		to: "deleting",
	});
	const wanted = await mail(inbox, 1);
	await mail(inbox, 5, { internalDate: Date.now() });
	await mail(inbox, 2, { bodyStorageKey: "file:///stored" });
	await mail(inbox, 3, { status: "moving" });
	await mail(inbox, 0);
	await mail(inbox, 4);
	for (const elsewhere of [rebuilding, refused, leaving]) {
		await mail(elsewhere, 1);
	}
	await mail(await folder("INBOX", "theirs"), 1);
	await repos.quarantine.upsert({
		...ACCOUNT,
		mailboxId: inbox,
		mailboxPath: "INBOX",
		uidValidity: 7,
		uid: 4,
		quarantinedAt: 1,
		attempts: 1,
		failureStage: "BodyParse",
		failureCode: "UnreadableBody",
		failureMessage: "no",
		workerVersion: "test",
		structure: [],
	});
	const listed = (gotSince?: number) =>
		repos.message.listWithoutText(ACCOUNT, {
			lateAfterMs: DAY_MS,
			ownJobLostAfterMs: DAY_MS,
			gotSince,
			limit: 10,
		});

	assert.deepEqual(
		(await listed()).map(({ createdAt, ...mail }) => mail),
		[{ messageId: wanted, mailboxId: inbox, uidValidity: 7, uid: 1 }],
	);
	assert.equal((await listed(1)).length, 1);
	assert.deepEqual(await listed(2), []);

	const warning = {
		...ACCOUNT,
		mailboxId: inbox,
		uidValidity: 7,
		uid: 1,
		stage: SyncWarningStage.Body,
	};
	await repos.syncWarning.claimRetry([warning], Date.now() - DAY_MS);
	assert.equal((await listed()).length, 1);
	await repos.syncWarning.recordFailures([warning]);
	assert.deepEqual(await listed(), []);
});
