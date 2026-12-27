import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import {
	createShippedSqliteDb,
	savedAccount,
	sharedDatabases,
} from "../test-sqlite.js";
import { messageObjectsInMemory } from "./message-objects.js";

const CONFIG = "config";
const SENT = 1_700_000_000_000;

describe("finding the row of a sighted mail", () => {
	const { db, immediate, close } = createShippedSqliteDb();
	after(close);
	const repos = createSqliteRepositories(
		sharedDatabases({ db, immediate }),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	const folders: Record<string, string> = {};

	const store = async (
		messageId: string,
		folder: string,
		uid: number,
		sentDate: number,
	) => {
		const mailboxId = folders[folder];
		const internalDate = SENT;
		await repos.message.create({
			messageId,
			mailboxId,
			uid,
			sequenceNumber: uid,
			rfc822Size: 100,
			internalDate,
		});
		await repos.threadMessage.create({
			accountConfigId: CONFIG,
			threadId: messageId,
			messageId,
			mailboxId,
			uid,
			messageIdHeader: `<${messageId}@example.com>`,
			fromEmail: "sender@example.com",
			subject: "Hello",
			referenceOrder: 0,
			internalDate,
			sentDate,
			isRead: false,
			isDeleted: false,
			hasAttachment: false,
			hasStars: false,
		});
	};

	before(async () => {
		for (const [name, accountId] of [
			["inbox", "account-1"],
			["archive", "account-1"],
			["other", "account-2"],
			["renamed", "account-1"],
			["other-renamed", "account-2"],
		]) {
			const created = await repos.mailbox.create({
				accountId: await savedAccount(db, accountId),
				namespacePrefix: "",
				hierarchyDelimiter: "/",
				fullPath: name,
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
			});
			assert.equal(created.outcome, "Created");
			if (created.outcome === "Created")
				folders[name] = created.mailbox.mailboxId;
		}
	});

	test("listByUids leaves out a row still carrying the UID of the folder it leaves", async () => {
		await store("settled", "archive", 5, SENT);
		await store("leaving", "inbox", 5, SENT + 1);
		await repos.message.transitionPlacement(
			"leaving",
			{ status: "active" },
			{
				status: "moving",
				mailboxId: folders.archive,
				originalMailboxId: folders.inbox,
				originalUid: 5,
			},
		);

		const rows = await repos.message.listByUids(folders.archive, [5, 6]);

		assert.deepEqual(
			rows.map((row) => row.messageId),
			["settled"],
		);
	});

	test("listUids and listActivePlacements leave out a row that a delete waits on, and one with the UID of the folder it left", async () => {
		await store("listed", "inbox", 120, SENT + 120);
		await store("in doubt", "inbox", 121, SENT + 121);
		await repos.message.transitionPlacement(
			"in doubt",
			{ status: "active" },
			{ syncStatus: "abandoned" },
		);
		await store("being deleted", "inbox", 122, SENT + 122);
		await repos.message.transitionPlacement(
			"being deleted",
			{ status: "active" },
			{ status: "deleting" },
		);
		await store("moved in", "archive", 123, SENT + 123);
		await repos.message.transitionPlacement(
			"moved in",
			{ status: "active" },
			{
				mailboxId: folders.inbox,
				originalMailboxId: folders.archive,
				originalUid: 123,
			},
		);

		assert.deepEqual(
			await repos.message.listUids(folders.inbox, 119, 10),
			[120, 121],
		);
		const placed = await repos.message.listActivePlacements(
			folders.inbox,
			[120, 121, 122, 123],
			10,
		);
		assert.deepEqual(
			placed.map(({ messageId }) => messageId),
			["listed", "in doubt"],
		);
	});

	test("listIdentityCandidates finds rows of this account by Date, and by id whatever the Date", async () => {
		await store("same-date", "inbox", 10, SENT + 10);
		await store("same-id", "inbox", 11, SENT + 11);
		await store("neither", "inbox", 12, SENT + 12);
		await store("other-account", "other", 10, SENT + 10);

		const rows = await repos.message.listIdentityCandidates(
			CONFIG,
			"account-1",
			[SENT + 10],
			["same-id"],
		);

		assert.deepEqual(rows.map((row) => row.messageId).sort(), [
			"same-date",
			"same-id",
		]);
		const [found] = rows.filter((row) => row.messageId === "same-date");
		assert.equal(found.messageIdHeader, "<same-date@example.com>");
		assert.equal(found.fromEmail, "sender@example.com");
		assert.equal(found.sentDate, SENT + 10);
		assert.equal(found.rfc822Size, 100);
	});

	test("listIdentityCandidates finds a row whose save broke off before it was listed", async () => {
		await repos.envelope.createEnvelope({
			envelopeId: "ignored",
			messageId: "unlisted",
			dateValue: SENT + 20,
			dateRaw: "",
			messageIdValue: "<unlisted@example.com>",
			subject: "Hello",
		});
		await repos.message.create({
			messageId: "unlisted",
			mailboxId: folders.inbox,
			uid: 20,
			sequenceNumber: 20,
			rfc822Size: 100,
			internalDate: SENT,
		});

		const [found] = await repos.message.listIdentityCandidates(
			CONFIG,
			"account-1",
			[],
			["unlisted"],
		);

		assert.equal(found.messageIdHeader, "<unlisted@example.com>");
		assert.equal(found.sentDate, SENT + 20);
	});

	test("listIdentityCandidates finds a mail of a folder that another program renamed by id only", async () => {
		await store("mine", "renamed", 30, SENT + 30);
		await store("theirs", "other-renamed", 30, SENT + 30);
		await repos.mailbox.delete("account-1", folders.renamed);
		await repos.mailbox.delete("account-2", folders["other-renamed"]);
		const find = (sentDates: number[], messageIds: string[]) =>
			repos.message.listIdentityCandidates(
				CONFIG,
				"account-1",
				sentDates,
				messageIds,
			);

		assert.deepEqual(await find([SENT + 30], []), []);
		const found = await find([SENT + 30], ["mine"]);
		assert.deepEqual(
			found.map(({ messageId, folderIsGone }) => ({ messageId, folderIsGone })),
			[{ messageId: "mine", folderIsGone: true }],
		);
	});

	test("deleteOnceEmpty hides a folder until none of its mail has a row, and gives its path free", async () => {
		const accountId = "account-1";
		const folder = async (fullPath: string) => {
			const created = await repos.mailbox.create({
				accountId,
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
			});
			assert.equal(created.outcome, "Created");
			return created.mailbox.mailboxId;
		};
		const waiting = async () =>
			(
				await repos.mailbox.findBySyncStatus(accountId, MailboxSyncStatus.gone)
			).map(({ mailboxId }) => mailboxId);
		const mailboxId = await folder("projects");
		folders.projects = mailboxId;
		await store("standing", "projects", 40, SENT + 40);
		await store("on its way", "projects", 41, SENT + 41);
		await repos.message.transitionPlacement(
			"on its way",
			{ status: "active" },
			{
				status: "moving",
				mailboxId: folders.archive,
				originalMailboxId: mailboxId,
				originalUid: 41,
			},
		);

		// Anything that happened to the folder since it was read wins.
		await repos.mailbox.deleteOnceEmpty({
			accountId,
			mailboxId,
			fullPath: "its name before a rename",
		});
		await repos.mailbox.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.synced],
			to: MailboxSyncStatus.deleting,
		});
		await repos.mailbox.deleteOnceEmpty({
			accountId,
			mailboxId,
			fullPath: "projects",
		});
		assert.deepEqual(await waiting(), []);
		await repos.mailbox.transition(accountId, mailboxId, {
			from: [MailboxSyncStatus.deleting],
			to: MailboxSyncStatus.synced,
		});

		await repos.mailbox.deleteOnceEmpty({
			accountId,
			mailboxId,
			fullPath: "projects",
		});

		assert.deepEqual(await waiting(), [mailboxId]);
		await assert.rejects(repos.mailbox.get(accountId, mailboxId), {
			name: "NotFoundError",
		});
		assert.equal(await repos.mailbox.findByPath(accountId, "projects"), null);
		await assert.rejects(
			repos.labelMailbox.put({ labelId: "label", accountId, mailboxId }),
			{ name: "NotFoundError" },
		);
		assert.ok(
			(await repos.mailbox.listAllByAccount(accountId)).every(
				(listed) => listed.mailboxId !== mailboxId,
			),
		);
		const [found] = await repos.message.listIdentityCandidates(
			CONFIG,
			accountId,
			[SENT + 40],
			[],
		);
		assert.equal(found.messageId, "standing");
		assert.equal(found.folderIsGone, true);
		assert.notEqual(await folder("projects"), mailboxId);

		await repos.message.delete("standing", "MayReturn");
		await repos.mailbox.deleteOnceEmpty({
			accountId,
			mailboxId,
			fullPath: mailboxId,
		});
		assert.deepEqual(await waiting(), [mailboxId], "a move can still end here");

		await repos.message.delete("on its way", "MayReturn");
		await store("given-up copy", "projects", 42, SENT + 42);
		await repos.message.transitionPlacement(
			"given-up copy",
			{ status: "active" },
			{
				status: "deleted",
				syncStatus: "abandoned",
				abandonedMutation: "copy",
			},
		);
		await repos.mailbox.deleteOnceEmpty({
			accountId,
			mailboxId,
			fullPath: mailboxId,
		});
		assert.deepEqual(await waiting(), []);
		assert.deepEqual(await repos.message.get(["given-up copy"]), []);
	});
});
