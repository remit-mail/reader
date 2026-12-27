import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
	type AccountItem,
	filterRuleFromClauses,
	type OutboxMessageItem,
} from "@remit/data-ports";
import {
	AccountRemovedError,
	CalendarOvertakenError,
	isNotFoundError,
	NotFoundError,
} from "@remit/data-ports/errors";
import {
	connectedCalendarUrlSegment,
	deriveCalendarId,
	deriveMessageId,
} from "@remit/data-ports/id";
import {
	ConfigImportRefKind,
	ConfigImportState,
	ConnectionState,
	FilterMatchOperator,
	FilterScope,
	MessageSystemFlag,
	OutboxMessageStatus,
	QuarantineFailureStage,
	SyncWarningStage,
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
import { savedAccountConfig, savingAccountConfig } from "../test-sqlite.js";
import type { OpenTestStores } from "../test-stores.js";
import {
	type CascadeEntity,
	runDrizzleCascadeDelete,
} from "./cascade-delete.js";
import { OutboxMessageRepo } from "./i4-outbox-message.js";
import { messageObjectsInMemory } from "./message-objects.js";
import {
	deleteAccountRow,
	dropSettingsOfGoneFolders,
} from "./removed-account.js";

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
			savingAccountConfig(stores.app.db, repos.account, "create");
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

		const listed = (
			accountConfigId: string,
			listing: {
				messageId: string;
				messageIdHeader?: string;
				mailboxId: string;
				subject: string;
			},
		) =>
			repos.threadMessage.create({
				...listing,
				accountConfigId,
				threadId: randomId(),
				uid: 1,
				referenceOrder: 0,
				internalDate: 1,
				sentDate: 1,
				isRead: false,
				isDeleted: false,
				hasAttachment: false,
				hasStars: false,
			});

		/** A mail that no folder leads to, with what it says about where it belongs. */
		const mailWithoutFolder = async (
			accountConfigId: string,
			{
				messageId = randomId(),
				messageIdHeader,
				bodyStorageKey,
				subject = messageId,
			}: {
				messageId?: string;
				messageIdHeader?: string;
				bodyStorageKey?: string;
				subject?: string;
			} = {},
		): Promise<string> => {
			const mailboxId = randomId();
			await repos.message.create({
				messageId,
				mailboxId,
				uid: 1,
				sequenceNumber: 1,
				rfc822Size: 1,
				internalDate: 1,
				bodyStorageKey,
			});
			await listed(accountConfigId, {
				messageId,
				messageIdHeader,
				mailboxId,
				subject,
			});
			return messageId;
		};

		const keyOf = (accountConfigId: string, accountId: string) =>
			`file:///storage/accounts/${accountConfigId}/${accountId}/messages/${randomId()}/body.eml`;

		test("finds the mail of a person that no folder leads to, and says which is of the account", async () => {
			const accountConfigId = randomId();
			const account = await seedMailbox(accountConfigId, "account");
			const { accountId } = account;
			const beside = randomId();
			const header = `<${randomId()}@example.com>`;
			const ofBeside = {
				messageId: deriveMessageId(beside, header),
				messageIdHeader: header,
			};
			await mailIn(accountConfigId, account.mailboxId, "in a folder");
			await mailWithoutFolder(randomId());
			await mailWithoutFolder(randomId(), {
				bodyStorageKey: keyOf(randomId(), accountId),
			});
			const listedElsewhere = async (mail?: {
				messageId: string;
				messageIdHeader: string;
			}) => {
				const messageId = await mailWithoutFolder(accountConfigId, mail);
				await listed(randomId(), {
					messageId,
					mailboxId: randomId(),
					subject: messageId,
				});
				return messageId;
			};
			await listedElsewhere();
			const other = `<${randomId()}@example.com>`;

			const expected = new Map([
				[
					await mailWithoutFolder(accountConfigId, {
						messageId: deriveMessageId(accountId, header),
						messageIdHeader: header,
					}),
					true,
				],
				[
					await mailWithoutFolder(accountConfigId, {
						bodyStorageKey: keyOf(accountConfigId, accountId),
					}),
					true,
				],
				[await mailWithoutFolder(accountConfigId, ofBeside), false],
				[
					await mailWithoutFolder(accountConfigId, {
						bodyStorageKey: keyOf(accountConfigId, beside),
					}),
					false,
				],
				[await mailWithoutFolder(accountConfigId), false],
				[
					await listedElsewhere({
						messageId: deriveMessageId(accountId, other),
						messageIdHeader: other,
					}),
					true,
				],
			]);
			const found: [string, boolean][] = [];
			let continuationToken: string | undefined;
			do {
				const page = await repos.message.listWithoutFolder(
					{ accountConfigId, accountId },
					{ limit: 2, continuationToken },
				);
				for (const mail of page.items)
					found.push([mail.messageId, mail.isOfAccount]);
				continuationToken = page.continuationToken;
			} while (continuationToken !== undefined);

			assert.equal(found.length, expected.size);
			assert.deepEqual(new Map(found), expected);
		});

		test("deletes a mail with its words in the search index only while no folder leads to it", async () => {
			const accountConfigId = randomId();
			const { mailboxId } = await seedMailbox(accountConfigId, "account");
			const moved = await mailWithoutFolder(accountConfigId, {
				subject: "moved",
			});
			await repos.message.updateUid(moved, 2, mailboxId);
			const before = await everything();
			const messageIds = [
				moved,
				await mailWithoutFolder(accountConfigId, { subject: SECRET }),
			];
			// A stop between the index and the mail.
			const stopped = composeSqliteRepositories(
				{
					...stores,
					mail: {
						...stores.mail,
						batch: async () => {
							throw new Error("the box went away");
						},
					},
				},
				messageObjectsInMemory(),
			);

			await assert.rejects(
				stopped.message.deleteWithoutFolder(messageIds),
				/the box went away/,
			);
			assert.deepEqual(await indexed(), []);
			await repos.message.deleteWithoutFolder(messageIds);

			assert.equal(await everything(), before);
			assert.deepEqual(await indexed(), ["moved"]);
		});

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

		test("everything of a mailbox that is imported again before its row goes stays", async () => {
			const accountConfigId = randomId();
			const { accountId } = await repos.account.create({
				accountConfigId,
				...settingsOf("removed"),
			});
			await repos.account.markRemoved(accountId, 1);
			let imported = "";
			const { app } = stores;

			await deleteAccountRow(
				{
					...stores,
					app: {
						...app,
						batch: (async (statements) => {
							await repos.account.delete(accountId);
							await seedMailbox(accountConfigId, "again", accountId);
							await importOf(accountConfigId, [{ accountId, tag: "again" }]);
							imported = await everything();
							return app.batch(statements);
						}) as typeof app.batch,
					},
				},
				accountId,
			);

			assert.equal(await everything(), imported);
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

		/** The ways an account goes, as what is there when a write comes late. */
		const REMOVALS: Record<
			string,
			(account: { accountId: string; accountConfigId: string }) => unknown
		> = {
			"an account that is being removed": ({ accountId }) =>
				repos.account.markRemoved(accountId, Date.now()),
			"an account that was removed": ({ accountId }) =>
				repos.account.delete(accountId),
			"a Remit account that is being removed": ({ accountConfigId }) =>
				repos.accountConfig.update(accountConfigId, { deletedAt: Date.now() }),
		};

		const messageOf = (accountConfigId: string, accountId: string) => ({
			accountConfigId,
			accountId,
			fromAddress: `${SECRET}@example.com`,
			toAddresses: ["someone@example.com"],
			messageIdValue: `<${randomId()}@example.com>`,
			status: OutboxMessageStatus.draft,
		});

		/** A message with a file, and what makes both a draft of another account. */
		const draftOf = async (
			accountConfigId: string,
			accountId: string,
			status: OutboxMessageItem["status"] = OutboxMessageStatus.draft,
		) => {
			const { outboxMessageId } = await repos.outboxMessage.create(
				messageOf(accountConfigId, accountId),
			);
			const outboxAttachmentId = randomId();
			await repos.outboxAttachment.reserve(
				{
					outboxAttachmentId,
					outboxMessageId,
					accountId,
					accountConfigId,
					filename: "notes.txt",
					contentType: "text/plain",
					sizeBytes: 1,
					storageKey: `${accountId}/${outboxAttachmentId}`,
					reservationExpiresAt: 60,
				},
				{ maxTotalBytes: 10, maxCount: 1, nowSeconds: 0 },
			);
			const draft = await repos.outboxMessage.update(
				accountConfigId,
				outboxMessageId,
				{ status },
			);
			const moveTo = (target: string, outbox = repos.outboxMessage) =>
				outbox.moveToAccount(
					accountConfigId,
					draft,
					{
						outboxMessageId: randomId(),
						accountId: target,
						fromAddress: "moved@example.com",
						messageIdValue: `<${randomId()}@example.com>`,
						files: [
							{
								outboxAttachmentId,
								storageKey: `${target}/${outboxAttachmentId}`,
							},
						],
					},
					{ subject: "Moved", status: OutboxMessageStatus.draft },
				);
			return { draft, moveTo };
		};

		for (const [name, remove] of Object.entries(REMOVALS)) {
			test(`${name} gets no folder and no message any more`, async () => {
				const { accountConfigId } = await repos.accountConfig.create({
					userId: randomId(),
					name: "Me",
				});
				const kept = await seedMailbox(randomId(), "kept");
				await draftOf(randomId(), kept.accountId);
				const { accountId } = await repos.account.create({
					accountConfigId,
					...settingsOf(SECRET),
				});
				await remove({ accountId, accountConfigId });
				const before = await everything();
				const message = messageOf(accountConfigId, accountId);

				for (const write of [
					() => folderOf(accountId),
					() => repos.outboxMessage.create(message),
					() => repos.outboxMessage.createOnce(message, randomId()),
					() => invitationOf(accountConfigId, accountId, SECRET),
				])
					await assert.rejects(
						write(),
						(error) =>
							error instanceof AccountRemovedError && isNotFoundError(error),
					);

				assert.equal(await everything(), before);
			});
		}

		for (const [name, remove] of Object.entries({
			"that is being removed": (accountConfigId: string) =>
				repos.accountConfig.update(accountConfigId, { deletedAt: 1 }),
			"that was removed": async (accountConfigId: string) => {
				await repos.accountConfig.update(accountConfigId, { deletedAt: 1 });
				await repos.accountConfig.delete({ accountConfigId, deletedAt: 1 });
			},
		}))
			test(`a Remit account ${name} gets no label, filter, organize job or address any more`, async () => {
				const accountConfigId = await savedAccountConfig(stores.app.db);
				await savedAccountConfig(stores.app.db);
				const rule = filterRuleFromClauses({
					matchOperator: FilterMatchOperator.And,
					literalClauses: [],
				});
				const filter = {
					accountConfigId,
					name: SECRET,
					scope: FilterScope.Standing,
					rule,
				};
				await remove(accountConfigId);
				const before = await everything();

				for (const write of [
					() => repos.label.create({ accountConfigId, name: SECRET }),
					() => repos.label.upsertByName({ accountConfigId, name: SECRET }),
					() => repos.filter.create(filter),
					() =>
						repos.organizeJobRequest.create({
							accountConfigId,
							userId: accountConfigId,
							filterId: "None",
							rule,
							actionLabelId: "None",
							actionMailboxId: "None",
							sourceMailboxId: "None",
							startPosition: "",
							sentAfter: "None",
							sentBefore: "None",
							ttl: 0,
						}),
					async () => {
						const { addressId } = await repos.address.upsertAddress({
							addressId: randomId(),
							accountConfigId,
							localPart: SECRET,
							domain: "example.com",
							normalizedEmail: `${SECRET}@example.com`,
							normalizedCompound: SECRET,
						});
						await repos.address.takeBackWhenRemoved(accountConfigId, [
							addressId,
						]);
					},
				])
					await assert.rejects(write(), AccountRemovedError);
				assert.equal(await repos.filter.createUnlessNamed(filter), null);

				assert.equal(await everything(), before);
			});

		for (const status of [
			OutboxMessageStatus.draft,
			OutboxMessageStatus.failed,
			OutboxMessageStatus.blocked,
		])
			test(`a ${status} message that moves to an account that is being removed stays where it was`, async () => {
				const accountConfigId = randomId();
				const kept = await seedMailbox(accountConfigId, "kept");
				const removed = await seedMailbox(accountConfigId, SECRET);
				const { draft, moveTo } = await draftOf(
					accountConfigId,
					kept.accountId,
					status,
				);
				const files = () =>
					repos.outboxAttachment.listByOutboxMessage(
						accountConfigId,
						draft.outboxMessageId,
					);
				const held = await files();
				await repos.account.markRemoved(removed.accountId, Date.now());

				await assert.rejects(moveTo(removed.accountId), AccountRemovedError);

				const stored = await repos.outboxMessage.get(
					accountConfigId,
					draft.outboxMessageId,
				);
				assert.deepEqual(stored, {
					...draft,
					subject: "Moved",
					status: OutboxMessageStatus.draft,
					updatedAt: stored.updatedAt,
				});
				assert.deepEqual(
					(await files()).map(({ storageKey }) => storageKey),
					held.map(({ storageKey }) => storageKey),
				);
			});

		test("a message comes back when the clean-up of its new account took it along", async () => {
			const accountConfigId = randomId();
			const kept = await seedMailbox(accountConfigId, "kept");
			const removed = await seedMailbox(accountConfigId, SECRET);
			const { draft, moveTo } = await draftOf(accountConfigId, kept.accountId);
			const files = () =>
				repos.outboxAttachment.listByOutboxMessage(
					accountConfigId,
					draft.outboxMessageId,
				);
			const held = await files();
			let isCleanedUp = false;
			const outbox = new OutboxMessageRepo(
				stores.mail.db,
				async (items) => {
					const written = await stores.mail.batch(items);
					if (!isCleanedUp) {
						isCleanedUp = true;
						await repos.account.markRemoved(removed.accountId, Date.now());
						await purge(removed.accountId, removed.mailboxId);
					}
					return written;
				},
				stores.mail.maxBoundParameters,
				stores.app.db,
			);

			await assert.rejects(
				moveTo(removed.accountId, outbox),
				AccountRemovedError,
			);

			const { items } = await repos.outboxMessage.listByAccounts([
				kept.accountId,
				removed.accountId,
			]);
			assert.deepEqual(items, [
				{ ...draft, subject: "Moved", updatedAt: items[0]?.updatedAt },
			]);
			assert.deepEqual(await files(), held);
		});

		test("a draft that moves while both its accounts are removed goes", async () => {
			const accountConfigId = randomId();
			const from = await seedMailbox(accountConfigId, "from");
			const to = await seedMailbox(accountConfigId, "to");
			const { moveTo } = await draftOf(accountConfigId, from.accountId);
			await repos.account.markRemoved(from.accountId, Date.now());
			await repos.account.markRemoved(to.accountId, Date.now());

			await assert.rejects(moveTo(to.accountId), AccountRemovedError);

			for (const table of [
				mailTables.outboxMessages,
				mailTables.outboxAttachments,
			])
				assert.deepEqual(await stores.mail.db.select().from(table), []);
		});

		test("nothing is written for a folder or a message that went", async () => {
			const accountConfigId = randomId();
			const accountId = randomId();
			const mailboxId = randomId();
			const before = await everything();

			assert.equal(
				await repos.mailboxLock.tryAcquireLock(
					mailboxId,
					"sync",
					accountId,
					randomId(),
					60,
				),
				false,
			);
			await assert.rejects(
				repos.mailboxSpecialUse.create(mailboxId, "Sent"),
				NotFoundError,
			);
			await assert.rejects(
				repos.outboxAttachment.reserve(
					{
						outboxAttachmentId: randomId(),
						outboxMessageId: randomId(),
						accountId,
						accountConfigId,
						filename: "notes.txt",
						contentType: "text/plain",
						sizeBytes: 1,
						storageKey: "key",
						reservationExpiresAt: 60,
					},
					{ maxTotalBytes: 10, maxCount: 1, nowSeconds: 0 },
				),
				NotFoundError,
			);
			await assert.rejects(
				repos.labelMailbox.put({ labelId: randomId(), accountId, mailboxId }),
				NotFoundError,
			);
			const warning = {
				accountConfigId,
				accountId,
				mailboxId,
				uidValidity: 1,
				uid: 1,
				stage: SyncWarningStage.Body,
			};
			await repos.syncWarning.recordFailures([warning]);
			await repos.syncWarning.claimRetry([warning], 0);
			await repos.junkRescue.record(accountId, "hash");
			await repos.quarantine.upsert({
				accountConfigId,
				accountId,
				mailboxId,
				uidValidity: 1,
				uid: 1,
				mailboxPath: "INBOX",
				quarantinedAt: 0,
				attempts: 1,
				failureStage: QuarantineFailureStage.BodyParse,
				failureCode: "UnreadableBody",
				failureMessage: "",
				workerVersion: "1",
			});

			assert.equal(await everything(), before);
		});

		test("nothing is written for a mail that went", async () => {
			const messageId = randomId();
			const accountConfigId = randomId();
			const mailboxId = randomId();
			const before = await everything();

			for (const write of [
				() => repos.messageFlag.addFlag(messageId, MessageSystemFlag.Seen),
				() =>
					repos.flagPush.put({
						messageId,
						flagName: MessageSystemFlag.Seen,
						accountId: randomId(),
						accountConfigId,
						mailboxId,
						operation: "add",
					}),
				() =>
					repos.messageLabel.apply({
						messageId,
						labelId: randomId(),
						accountConfigId,
					}),
				() =>
					repos.threadMessage.create({
						accountConfigId,
						threadId: randomId(),
						messageId,
						mailboxId,
						uid: 1,
						referenceOrder: 0,
						internalDate: 0,
						sentDate: 0,
						isRead: false,
						isDeleted: false,
						hasAttachment: false,
						hasStars: false,
					}),
			])
				await assert.rejects(write(), NotFoundError);

			assert.equal(await everything(), before);
			assert.deepEqual(await indexed(), []);
		});
	});
};
