import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import {
	composeFolderRoleAppointmentName,
	meetsTrashAssurance,
} from "@remit/data-ports/folder-role";
import { CanonicalMailboxRole } from "@remit/domain-enums";
import { NODE_SQLITE_LIMITS } from "../bound-parameters.js";
import {
	accountConfigTable,
	accountSettingTable,
	accountTable,
	mailboxSpecialUseTable,
	mailboxTable,
} from "../schema.js";
import { createSqliteRepositories } from "../sqlite-repositories.js";
import { createSqliteTestDb } from "../test-db-sqlite.js";
import { savedAccountConfig, sharedDatabases } from "../test-sqlite.js";
import type { AccountSettingRepo } from "./i4-account-setting.js";
import type { MailboxRepo } from "./i4-mailbox.js";
import type { MailboxSpecialUseRepo } from "./i4-mailbox-special-use.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { mailboxCreated } from "./test-helpers.js";

const makeMailboxInput = (
	accountId: string,
	fullPath: string,
	hierarchyDelimiter = "/",
) => ({
	accountId,
	namespaceType: "personal" as const,
	namespacePrefix: "",
	hierarchyDelimiter,
	fullPath,
	uidValidity: 1,
	uidNext: 1,
	highestModseq: "0",
	messageCount: 0,
	unseenCount: 0,
	deletedCount: 0,
	totalSize: 0,
	lastSyncUid: 0,
	highWaterMarkUid: 0,
	lastMessageSyncAt: Date.now(),
	statusRefused: false,
});

describe("MailboxSpecialUseRepo role lookups (sqlite)", () => {
	let close: () => Promise<void>;
	let repo: MailboxSpecialUseRepo;
	let mailboxes: MailboxRepo;
	let accountSettings: AccountSettingRepo;
	let db: Awaited<ReturnType<typeof createSqliteTestDb>>["db"];

	before(async () => {
		const testDb = await createSqliteTestDb({
			account: accountTable,
			accountConfig: accountConfigTable,
			accountSetting: accountSettingTable,
			mailbox: mailboxTable,
			mailboxSpecialUse: mailboxSpecialUseTable,
		});
		close = testDb.close;
		db = testDb.db;
		const repos = createSqliteRepositories(
			sharedDatabases(testDb),
			NODE_SQLITE_LIMITS,
			messageObjectsInMemory(),
		);
		repo = repos.mailboxSpecialUse;
		mailboxes = repos.mailbox;
		accountSettings = repos.accountSetting;
	});

	after(async () => {
		await close();
	});

	const makeAccount = async (): Promise<{
		accountId: string;
		accountConfigId: string;
	}> => {
		const accountId = randomUUID();
		const accountConfigId = await savedAccountConfig(db);
		const now = Date.now();
		await db.insert(accountTable).values({
			accountId,
			accountConfigId,
			username: `${accountId}@remit.test`,
			email: `${accountId}@remit.test`,
			imapHost: "imap.remit.test",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			isActive: true,
			connectionState: "authenticated",
			syncedServices: ["Mail"],
			createdAt: now,
			updatedAt: now,
		} as never);
		return { accountId, accountConfigId };
	};

	const appoint = (
		accountConfigId: string,
		accountId: string,
		role: (typeof CanonicalMailboxRole)[keyof typeof CanonicalMailboxRole],
		mailboxId: string,
	): Promise<unknown> =>
		accountSettings.upsert({
			accountConfigId,
			name: composeFolderRoleAppointmentName(accountId, role),
			value: { kind: "String", value: mailboxId },
		});

	test("the appointment beats the folder the server flagged", async () => {
		const { accountId, accountConfigId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const flagged = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "Junk")),
		);
		await repo.create(flagged.mailboxId, "Junk");
		const chosen = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Rubbish")),
		);
		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Junk,
			chosen.mailboxId,
		);

		const found = await repo.findJunkMailbox(accountId);
		assert.equal(found?.mailboxId, chosen.mailboxId);
	});

	test("proposes [Gmail]/Trash beside a top-level Bin, and yields to the appointment", async () => {
		// #837: joining Trash to the leaf-name resolver made depth outrank the
		// name, so `Bin` beat `[Gmail]/Trash` and deletes landed in the folder
		// the user keeps mail in. `bin` is no longer a hint, and an appointment
		// overrides the proposal either way.
		const { accountId, accountConfigId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const bin = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "Bin")),
		);
		const gmailTrash = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "[Gmail]/Trash")),
		);

		assert.equal(
			(await repo.findTrashMailbox(accountId))?.mailboxId,
			gmailTrash.mailboxId,
		);

		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Trash,
			bin.mailboxId,
		);
		assert.equal(
			(await repo.findTrashMailbox(accountId))?.mailboxId,
			bin.mailboxId,
		);
	});

	test("an appointment on a mailbox that is gone falls back rather than resolving to nothing", async () => {
		const { accountId, accountConfigId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const archive = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Archive")),
		);
		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Archive,
			randomUUID(),
		);

		const found = await repo.findArchiveMailbox(accountId);
		assert.equal(found?.mailboxId, archive.mailboxId);
	});

	test("never offers a user folder named Deleted as the Trash to expunge", async () => {
		// Empty Trash EXPUNGES what this returns. An ordinary folder called
		// `Deleted` matches the name proposal, and emptying it would destroy mail
		// the user never put in a trash folder (audit #841).
		const { accountId, accountConfigId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const keepsakes = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "Deleted")),
		);
		const trash = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "[Gmail]/Trash")),
		);

		const proposal = await repo.resolveTrashRole(accountId);
		assert.equal(proposal.kind, "proposed");
		assert.equal(meetsTrashAssurance(proposal, "confirmed"), false);

		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Trash,
			trash.mailboxId,
		);
		assert.deepEqual(await repo.resolveTrashRole(accountId), {
			kind: "appointed",
			mailbox: { mailboxId: trash.mailboxId, fullPath: "[Gmail]/Trash" },
		});
		assert.notEqual(trash.mailboxId, keepsakes.mailboxId);
	});

	test("finds the Trash of the accounts it is asked for", async () => {
		const { accountId, accountConfigId } = await makeAccount();
		const flagged = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "Trash")),
		);
		await repo.create(flagged.mailboxId, "Trash");
		const find = async () =>
			repo.findTrashMailboxIds(
				[accountId],
				await accountSettings.listByAccountConfig(accountConfigId),
			);

		assert.deepEqual(await find(), [flagged.mailboxId]);

		const bin = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "Bin")),
		);
		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Trash,
			bin.mailboxId,
		);
		assert.deepEqual(await find(), [bin.mailboxId]);
	});

	test("keeps a stale Trash appointment visible instead of answering the fallback", async () => {
		// The appointed folder is gone — deleted by another client. `null` and the
		// flagged folder both hide that; the resolution names the id the user chose
		// so a refusal can offer the repair (#887).
		const { accountId, accountConfigId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const flagged = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "[Gmail]/Trash")),
		);
		await repo.create(flagged.mailboxId, "Trash");
		const appointed = randomUUID();
		await appoint(
			accountConfigId,
			accountId,
			CanonicalMailboxRole.Trash,
			appointed,
		);

		assert.deepEqual(await repo.resolveTrashRole(accountId), {
			kind: "appointment_stale",
			appointedMailboxId: appointed,
			fallback: {
				kind: "flagged",
				mailbox: { mailboxId: flagged.mailboxId, fullPath: "[Gmail]/Trash" },
			},
		});

		// The flagged folder is where a delete files mail, and no evidence at all
		// that the user meant it to be emptied.
		assert.equal(
			meetsTrashAssurance(await repo.resolveTrashRole(accountId), "confirmed"),
			false,
		);
		assert.equal(
			(await repo.findTrashMailbox(accountId))?.mailboxId,
			flagged.mailboxId,
		);
	});

	test("resolves an INBOX-nested Junk folder that advertises \\Junk", async () => {
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const spam = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Spam")),
		);
		await repo.create(spam.mailboxId, "Junk");

		const found = await repo.findJunkMailbox(accountId);
		assert.equal(found?.mailboxId, spam.mailboxId);
	});

	test("resolves an INBOX-nested Junk folder that advertises no special use", async () => {
		// The name fallback used to compare the whole path against a list of
		// bare names, so `INBOX/Spam` resolved to nothing on a server that
		// advertises no \Junk.
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const spam = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Spam")),
		);

		const found = await repo.findJunkMailbox(accountId);
		assert.equal(found?.mailboxId, spam.mailboxId);
	});

	test("resolves an INBOX-nested Trash folder that advertises no special use", async () => {
		// #837: `findTrashMailbox` carried its own copy of the discarded
		// whole-path rule, so `INBOX/Trash` resolved to nothing and a delete
		// refused on an account that plainly has a Trash folder.
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const trash = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Trash")),
		);

		assert.equal(
			(await repo.findTrashMailbox(accountId))?.mailboxId,
			trash.mailboxId,
		);
		// A unique conventional name directly under INBOX is detected and
		// trusted for expunge as well as filing (#1693).
		assert.equal(
			meetsTrashAssurance(await repo.resolveTrashRole(accountId), "confirmed"),
			true,
		);
	});

	test("resolves an INBOX-nested Archive folder that advertises no special use", async () => {
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		const archive = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Archive")),
		);

		assert.equal(
			(await repo.findArchiveMailbox(accountId))?.mailboxId,
			archive.mailboxId,
		);
	});

	test("splits the leaf on the account's own delimiter, not on a slash", async () => {
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX", ".")),
		);
		const trash = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX.Trash", ".")),
		);
		const archive = mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX.Archive", ".")),
		);

		assert.equal(
			(await repo.findTrashMailbox(accountId))?.mailboxId,
			trash.mailboxId,
		);
		assert.equal(
			(await repo.findArchiveMailbox(accountId))?.mailboxId,
			archive.mailboxId,
		);
	});

	test("answers null when the account has no Junk folder at all", async () => {
		const { accountId } = await makeAccount();
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX")),
		);
		mailboxCreated(
			await mailboxes.create(makeMailboxInput(accountId, "INBOX/Work")),
		);

		assert.equal(await repo.findJunkMailbox(accountId), null);
	});
});
