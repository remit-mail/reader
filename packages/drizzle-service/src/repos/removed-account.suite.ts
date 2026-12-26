import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { AccountItem } from "@remit/data-ports";
import { CalendarOvertakenError } from "@remit/data-ports/errors";
import {
	connectedCalendarUrlSegment,
	deriveCalendarId,
} from "@remit/data-ports/id";
import {
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	OutboxMessageStatus,
} from "@remit/domain-enums";
import type { SqliteStores } from "../databases.js";
import { randomId } from "../id.js";
import * as appTables from "../schema-sets/app.js";
import * as mailTables from "../schema-sets/mail.js";
import { threadMessageSearchTable } from "../search/thread-message-search.js";
import {
	composeSqliteRepositories,
	type SqliteRepositories,
} from "../sqlite-repositories.js";
import type { OpenTestStores } from "../test-stores.js";
import {
	type CascadeEntity,
	runDrizzleCascadeDelete,
} from "./cascade-delete.js";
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
			await stores.search.db.delete(threadMessageSearchTable);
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
			repos.configImport.create(
				{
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
						filters: [
							{ name: "files nowhere", actionFolder: null },
							...entries.map(({ accountId, tag }, index) => ({
								name: `rule ${index}`,
								actionFolder: { accountId, folderPath: tag },
							})),
						],
					},
					unresolvedRefs: entries.map(({ accountId, tag }) => ({
						kind: ConfigImportRefKind.FolderRole,
						accountId,
						folderPath: tag,
						target: "Sent",
						mailboxId: "None",
					})),
				},
				[],
			);

		/** The account of each entry in the copy, and the one each rule files into. */
		const copyOf = async (importId: string) => {
			const { document } = await repos.configImport.get(importId);
			const { accounts, filters } = document as {
				accounts: { accountId: string }[];
				filters: { actionFolder: { accountId: string } | null }[];
			};
			return {
				accounts: accounts.map(({ accountId }) => accountId),
				rules: filters.map(({ actionFolder }) => actionFolder?.accountId),
			};
		};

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
			const [{ outboxMessageId }] = await repos.outboxMessage.createScheduled([
				{
					message: {
						accountConfigId,
						accountId,
						fromAddress: `${tag}@example.com`,
						toAddresses: [`${tag}@example.com`],
						messageIdValue: `<${randomId()}@example.com>`,
						status: OutboxMessageStatus.queued,
					},
					part: {
						calendarObjectId: randomId(),
						recipient: `${tag}@example.com`,
						method: "Request",
						sequence: 0,
						icalData: tag,
					},
				},
			]);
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

		const purge = (accountId: string, mailboxId: string) =>
			runDrizzleCascadeDelete(
				stores,
				[
					{ entityType: "Mailbox", key: { mailboxId } },
					{ entityType: "Account", key: { accountId } },
				],
				log,
			);

		/** A connected calendar with one event, and a change of it that waits. */
		const connect = async (
			{ accountConfigId, accountId }: AccountItem,
			tag: string,
		): Promise<string> => {
			await repos.account.update(accountId, {
				syncedServices: ["Mail", "Calendar"],
			});
			const urlSegment = connectedCalendarUrlSegment(accountId, tag);
			const calendarId = deriveCalendarId(accountConfigId, urlSegment);
			const changeId = randomId();
			await repos.calendarStore.commit([
				{
					kind: "ConnectCalendar",
					calendar: {
						accountConfigId,
						accountId,
						remoteCalendarId: tag,
						displayName: tag,
						color: "Cal1",
						timezone: "Europe/Amsterdam",
						readOnly: false,
						subscriptionEnabled: false,
					},
				},
				{
					kind: "PutChange",
					change: {
						calendarObjectId: randomId(),
						calendarId,
						resourceName: tag,
						accountConfigId,
						recurrenceId: "",
						changeId,
						kind: "Put",
						state: "Pending",
						baseIcalData: "",
						icalData: tag,
						reason: "",
					},
				},
			]);
			return changeId;
		};

		test("no calendar and no open change from the moment it is marked, and nothing goes before those were seen", async () => {
			const accountConfigId = randomId();
			const { calendarChange, calendarCollection } = repos.calendarStore.repos;
			const kept = await seedMailbox(accountConfigId, "kept");
			const removed = await seedMailbox(accountConfigId, SECRET);
			const keptChange = await connect(
				await repos.account.get(kept.accountId),
				"kept",
			);
			const change = await connect(
				await repos.account.get(removed.accountId),
				SECRET,
			);
			const before = await everything();

			for (const seen of [undefined, [], [keptChange]]) {
				await assert.rejects(
					repos.account.markRemoved(removed.accountId, Date.now(), seen),
					CalendarOvertakenError,
				);
				assert.equal(await everything(), before);
			}
			await repos.account.markRemoved(removed.accountId, Date.now(), [change]);

			const calendars =
				await calendarCollection.listByAccountConfig(accountConfigId);
			assert.deepEqual(
				calendars.map(({ accountId }) => accountId),
				[kept.accountId],
			);
			assert.deepEqual(
				(await calendarChange.list(accountConfigId)).map(
					({ changeId }) => changeId,
				),
				[keptChange],
			);
		});

		test("nothing in any table, once the purge is done", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "kept");
			const removed = await seedMailbox(accountConfigId, SECRET);
			await put(
				accountConfigId,
				"DefaultInvitationSenderAccountId",
				removed.accountId,
			);
			const { importId } = await importOf(accountConfigId, [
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

			const waiting = await invitationOf(
				accountConfigId,
				removed.accountId,
				SECRET,
			);
			await folderEntriesOf(removed.mailboxId);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId);

			const left = await everything();
			assert.ok(!left.includes(waiting), left);
			assert.ok(!left.includes(SECRET), left);
			assert.ok(!left.includes(removed.accountId), left);
			assert.ok(!left.includes(removed.mailboxId), left);
			assert.deepEqual(await copyOf(importId), {
				accounts: [kept.accountId],
				rules: [undefined, kept.accountId, undefined],
			});
		});

		test("nothing in the copy of an import that ran while the mailbox was removed", async () => {
			const accountConfigId = randomId();
			const removed = await seedMailbox(accountConfigId, SECRET);
			await repos.account.markRemoved(removed.accountId, 1);
			const { importId } = await importOf(accountConfigId, [
				{ accountId: removed.accountId, tag: SECRET },
			]);

			await purge(removed.accountId, removed.mailboxId);

			assert.deepEqual(await copyOf(importId), {
				accounts: [],
				rules: [undefined, undefined],
			});
		});

		/** A mail with an invitation, a label and its words in the search index. */
		const mailIn = async (
			accountConfigId: string,
			mailboxId: string,
			tag: string,
		): Promise<CascadeEntity[]> => {
			const messageId = randomId();
			await repos.message.create({
				messageId,
				mailboxId,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 1,
				internalDate: 1,
			});
			const { threadMessageId } = await repos.threadMessage.create({
				accountConfigId,
				threadId: randomId(),
				messageId,
				mailboxId,
				uid: 1,
				referenceOrder: 0,
				internalDate: 1,
				sentDate: 1,
				subject: tag,
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
			});
			await repos.messageLabel.apply({
				messageId,
				labelId: randomId(),
				accountConfigId,
			});
			await repos.calendarSuggestion.put({
				accountConfigId,
				messageId,
				bodyPartId: randomId(),
				icalUid: tag,
				sequence: 0,
				method: "Request",
				source: "IcalendarPart",
				summary: tag,
				dtStart: "2026-01-01T10:00:00Z",
				dtEnd: "2026-01-01T11:00:00Z",
				endsAtUtc: "2026-01-01T11:00:00Z",
				allDay: false,
				location: "",
				organizer: "",
				zoneCertainty: "Explicit",
				icalData: tag,
			});
			return [
				{ entityType: "Message", key: { accountConfigId, messageId } },
				{ entityType: "ThreadMessage", key: { threadMessageId } },
			];
		};

		const indexed = async (): Promise<string[]> =>
			(
				await stores.search.db
					.select({ subject: threadMessageSearchTable.subject })
					.from(threadMessageSearchTable)
			).map(({ subject }) => subject);

		test("a mail takes its invitation, its labels and its words in the search index along", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "kept");
			await mailIn(accountConfigId, kept.mailboxId, "kept");
			const before = await everything();
			const removed = await seedMailbox(accountConfigId, SECRET);
			const mail = await mailIn(accountConfigId, removed.mailboxId, SECRET);
			assert.deepEqual((await indexed()).sort(), ["kept", SECRET]);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			// A stop after the mail is gone and before the index follows it.
			const stopped = {
				...stores,
				search: {
					...stores.search,
					batch: async () => {
						throw new Error("the box went away");
					},
				},
			};
			await assert.rejects(
				runDrizzleCascadeDelete(stopped, mail, log),
				/the box went away/,
			);
			await purge(removed.accountId, removed.mailboxId);

			assert.equal(await everything(), before);
			assert.deepEqual(await indexed(), ["kept"]);
		});

		test("says how many settings of folders went, once their folder is gone", async () => {
			const accountConfigId = randomId();
			const { mailboxId } = await seedMailbox(accountConfigId, "kept");
			const drop = () => dropSettingsOfGoneFolders(stores, accountConfigId);

			assert.equal(await drop(), 0);
			await runDrizzleCascadeDelete(
				stores,
				[{ entityType: "Mailbox", key: { mailboxId } }],
				log,
			);

			assert.equal(await drop(), 1);
			assert.equal(await drop(), 0);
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

			assert.equal(await everything(), before);
		});

		test("an import that put its settings on the mailbox under another id loses them, one that is still in use does not", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "same-address");
			const removed = await seedMailbox(accountConfigId, "same-address");
			const { importId } = await importOf(accountConfigId, [
				{ accountId: kept.accountId, tag: "same-address" },
				{ accountId: randomId(), tag: "same-address" },
			]);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId);

			assert.deepEqual(await copyOf(importId), {
				accounts: [kept.accountId],
				rules: [undefined, kept.accountId, undefined],
			});
		});

		test("an entry that can belong to another mailbox with the same address stays, with its rule", async () => {
			const accountConfigId = randomId();
			await seedMailbox(accountConfigId, "same-address");
			const removed = await seedMailbox(accountConfigId, "same-address");
			const accountId = randomId();
			const { importId } = await importOf(accountConfigId, [
				{ accountId, tag: "same-address" },
			]);

			await repos.account.markRemoved(removed.accountId, Date.now() + 1);
			await purge(removed.accountId, removed.mailboxId);

			assert.deepEqual(await copyOf(importId), {
				accounts: [accountId],
				rules: [undefined, accountId],
			});
		});
	});
};
