import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import { sql } from "drizzle-orm";
import type { SqliteStores } from "../databases.js";
import { randomId } from "../id.js";
import * as appTables from "../schema-sets/app.js";
import * as mailTables from "../schema-sets/mail.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import { statementsOfMigration } from "../test-shipped-sqlite-schema.js";
import type { OpenTestStores } from "../test-stores.js";
import { runDrizzleCascadeDelete } from "./cascade-delete.js";
import { messageObjectsInMemory } from "./message-objects.js";
import { dropSettingsOfGoneFolders } from "./removed-account.js";

const log = { info: () => {} };

/** In every value that is the removed mailbox's own, so one search finds what stayed. */
const SECRET = "removed-secret";

type AccountInput = Parameters<SqliteRepositories["account"]["create"]>[0];

const settingsOf = (tag: string): Omit<AccountInput, "accountConfigId"> => ({
	username: `${tag}@example.com`,
	email: `${tag}@example.com`,
	authType: "oauthMicrosoft",
	syncedServices: ["Mail"],
	grantedScopes: [`https://example.com/${tag}`],
	passwordHash: `${tag}-password`,
	oauthRefreshTokenHash: `${tag}-token`,
	oauthTokenUpdatedAt: 1,
	imapHost: `imap.${tag}.example.com`,
	imapPort: 993,
	imapTls: true,
	imapStartTls: false,
	smtpEnabled: true,
	smtpHost: `smtp.${tag}.example.com`,
	smtpUsername: `${tag}-smtp`,
	smtpPasswordHash: `${tag}-smtp-password`,
	isActive: true,
	connectionState: ConnectionState.Authenticated,
	lastError: `${tag} was refused`,
});

export const removedAccountSuite = (open: OpenTestStores): void => {
	describe("what a removed mailbox leaves behind", () => {
		let stores: SqliteStores;
		let close: () => Promise<void>;
		let repos: SqliteRepositories;

		before(async () => {
			({ stores, close } = await open());
			repos = composeSqliteRepositories(stores, messageObjectsInMemory());
		});

		after(() => close());

		beforeEach(async () => {
			await stores.app.batch(
				Object.values(appTables).map((table) => stores.app.db.delete(table)),
			);
			await stores.mail.batch(
				Object.values(mailTables).map((table) => stores.mail.db.delete(table)),
			);
		});

		const folderOf = async (accountId: string): Promise<string> => {
			const created = await repos.mailbox.create({
				accountId,
				namespaceType: "personal",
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
			assert.equal(created.outcome, "Created");
			return created.mailbox.mailboxId;
		};

		const put = (accountConfigId: string, name: string, value: string) =>
			repos.accountSetting.upsert({
				accountConfigId,
				name,
				value: { kind: "String", value },
			});

		/** A mailbox with a setting of every kind that names it or its folder. */
		const seedMailbox = async (
			accountConfigId: string,
			tag: string,
			accountId = randomId(),
		) => {
			await repos.account.create({
				accountId,
				accountConfigId,
				...settingsOf(tag),
			});
			const mailboxId = await folderOf(accountId);
			for (const name of [
				`AccountSignaturePlainText#${accountId}`,
				`AccountDisplayName#${accountId}`,
				`FolderRoleAppointment#${accountId}#Sent`,
				`FolderRoleAppointmentLabel#${accountId}#Sent`,
				`MailboxDisplayName#${mailboxId}`,
			]) {
				await put(accountConfigId, name, tag);
			}
			return { accountId, mailboxId };
		};

		const importOf = (
			accountConfigId: string,
			entries: { accountId: string; tag: string }[],
		) =>
			repos.configImport.create({
				accountConfigId,
				schemaVersion: 1,
				state: ConfigImportState.Pending,
				document: {
					accounts: entries.map(({ accountId, tag }) => ({
						accountId,
						email: `${tag}@example.com`,
						isActive: true,
						signature: { plainText: tag, html: "" },
					})),
				},
				unresolvedRefs: entries.map(({ accountId, tag }) => ({
					kind: ConfigImportRefKind.FolderRole,
					accountId,
					folderPath: tag,
					target: "Sent",
					mailboxId: "None",
				})),
			});

		const contentOf = async (
			store: SqliteStores["app"],
			tables: Record<string, (typeof appTables)["accounts"]>,
		): Promise<string> =>
			JSON.stringify(
				await Promise.all(
					Object.values(tables).map((table) => store.db.select().from(table)),
				),
			);

		const everything = async (): Promise<string> =>
			(await contentOf(stores.app, appTables as never)) +
			(await contentOf(stores.mail, mailTables as never));

		/** An invitation that waits in the outbox, with its scheduling part. */
		const invitationOf = async (
			accountConfigId: string,
			accountId: string,
			tag: string,
		): Promise<string> => {
			const { outboxMessageId } = await repos.outboxMessage.create(
				{
					accountConfigId,
					accountId,
					fromAddress: `${tag}@example.com`,
					toAddresses: [`${tag}@example.com`],
					messageIdValue: `<${randomId()}@example.com>`,
					status: OutboxMessageStatus.queued,
				},
				{
					calendarObjectId: randomId(),
					recipient: `${tag}@example.com`,
					method: "Request",
					sequence: 0,
					icalData: tag,
				},
			);
			return outboxMessageId;
		};

		const folderEntriesOf = async (mailboxId: string): Promise<void> => {
			await stores.mail.db.insert(mailTables.mailboxSpecialUseEntries).values({
				mailboxSpecialUseId: randomId(),
				mailboxId,
				specialUse: "Sent",
			});
			await stores.mail.db.insert(mailTables.mailboxAttributeEntries).values({
				mailboxAttributeId: randomId(),
				mailboxId,
				attributeName: "\\HasChildren",
			});
			await stores.mail.db.insert(mailTables.mailboxFlags).values({
				mailboxFlagId: randomId(),
				mailboxId,
				flagName: "x",
				isPermanent: true,
			});
		};

		const purge = (
			accountId: string,
			mailboxId: string,
			outboxMessageIds: string[] = [],
		) =>
			runDrizzleCascadeDelete(
				stores,
				[
					...outboxMessageIds.map((outboxMessageId) => ({
						entityType: "OutboxMessage",
						key: { outboxMessageId },
					})),
					{ entityType: "Mailbox", key: { mailboxId } },
					{ entityType: "Account", key: { accountId } },
				],
				log,
			);

		const migrate = async (): Promise<void> => {
			for (const statement of statementsOfMigration(
				"app",
				"empty_removed_mailboxes",
			)) {
				await stores.app.db.run(sql.raw(statement));
			}
			for (const statement of statementsOfMigration(
				"mail",
				"drop_rows_without_owner",
			)) {
				await stores.mail.db.run(sql.raw(statement));
			}
		};

		test("nothing in any table, once the purge is done", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "kept");
			const removed = await seedMailbox(accountConfigId, SECRET);
			await put(
				accountConfigId,
				"DefaultInvitationSenderAccountId",
				removed.accountId,
			);
			await importOf(accountConfigId, [
				{ accountId: kept.accountId, tag: "kept" },
				{ accountId: removed.accountId, tag: SECRET },
			]);
			await stores.mail.db.insert(mailTables.labelMailboxes).values({
				labelMailboxId: randomId(),
				labelId: randomId(),
				accountId: removed.accountId,
				mailboxId: removed.mailboxId,
				createdAt: 0,
				updatedAt: 0,
			});

			const [listed, unlisted] = [
				await invitationOf(accountConfigId, removed.accountId, SECRET),
				await invitationOf(accountConfigId, removed.accountId, SECRET),
			];
			await folderEntriesOf(removed.mailboxId);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId, [listed]);

			const left = await everything();
			assert.ok(!left.includes(listed), left);
			assert.ok(!left.includes(unlisted), left);
			assert.ok(!left.includes(SECRET), left);
			assert.ok(!left.includes(removed.accountId), left);
			assert.ok(!left.includes(removed.mailboxId), left);
		});

		test("everything of the mailbox beside it stays", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "kept");
			await put(
				accountConfigId,
				"DefaultInvitationSenderAccountId",
				kept.accountId,
			);
			await put(accountConfigId, "Theme", "dark");
			await invitationOf(accountConfigId, kept.accountId, "kept");
			await folderEntriesOf(kept.mailboxId);
			await importOf(accountConfigId, [
				{ accountId: kept.accountId, tag: "kept" },
			]);
			const before = await everything();
			const removed = await seedMailbox(accountConfigId, SECRET);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId);
			await migrate();

			assert.equal(await everything(), before);
		});

		test("an import that put its settings on the mailbox under another id loses them, one that is still in use does not", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "same-address");
			const removed = await seedMailbox(accountConfigId, "same-address");
			await importOf(accountConfigId, [
				{ accountId: kept.accountId, tag: "same-address" },
				{ accountId: randomId(), tag: "same-address" },
			]);
			const { importId } = (
				await repos.configImport.listByAccountConfig(accountConfigId)
			)[0] as { importId: string };

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId);

			const { document } = await repos.configImport.get(importId);
			assert.deepEqual(
				(document.accounts as { accountId: string }[]).map(
					(entry) => entry.accountId,
				),
				[kept.accountId],
			);
		});

		for (const { title, sibling } of [
			{ title: "with another mailbox beside it", sibling: true },
			{ title: "that was the only one", sibling: false },
		]) {
			test(`only a bare row for a mailbox ${title}, removed before the migration`, async () => {
				const accountConfigId = randomId();
				const kept = sibling
					? await seedMailbox(accountConfigId, "kept")
					: undefined;
				const removed = await seedMailbox(accountConfigId, SECRET);
				await put(
					accountConfigId,
					"DefaultInvitationSenderAccountId",
					removed.accountId,
				);
				await importOf(accountConfigId, [
					{ accountId: removed.accountId, tag: SECRET },
				]);
				await repos.account.update(removed.accountId, {
					deletedAt: Date.now() + 1,
					isActive: false,
				});
				await invitationOf(accountConfigId, removed.accountId, SECRET);
				await folderEntriesOf(removed.mailboxId);
				await repos.mailbox.delete(removed.accountId, removed.mailboxId);
				await stores.mail.db.delete(mailTables.outboxMessages);

				await migrate();
				if (kept) await dropSettingsOfGoneFolders(stores, accountConfigId);

				const left = await everything();
				assert.ok(!left.includes(SECRET), left);
				assert.ok(!left.includes(removed.mailboxId), left);
				const [bare] = await repos.account.get([removed.accountId]);
				assert.equal(bare?.imapHost, "");
				assert.equal(left.split(removed.accountId).length, 2, left);
				const [imported] =
					await repos.configImport.listByAccountConfig(accountConfigId);
				assert.equal(imported?.state, ConfigImportState.Complete);
				if (!kept) return;
				const [stillThere] = await repos.account.get([kept.accountId]);
				assert.equal(stillThere?.passwordHash, "kept-password");
				assert.equal(
					(await repos.accountSetting.listByAccountConfig(accountConfigId))
						.length,
					5,
				);
			});
		}
	});
};
