import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	symlink,
	truncate,
	unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it, type TestContext } from "node:test";
import type {
	UpdateAccountExportRequestInput,
	UpdateAccountInput,
} from "@remit/data-ports";
import { MailboxCursorState } from "@remit/domain-enums";
import {
	accountExportRequestTable,
	accountTable,
	composeSqliteRepositories,
	mailboxTable,
	messageObjectsInMemory,
	messageTable,
	NODE_SQLITE_LIMITS,
	openSqliteDatabases,
	syncStores,
} from "@remit/drizzle-service";
import { createShippedSqliteFiles } from "@remit/drizzle-service/test-sqlite";
import { noopLogger } from "@remit/logger";
import type { SyncMessageBodyEvent } from "@remit/mailbox-service";
import {
	buildExportArchiveKey,
	type StorageService,
} from "@remit/storage-service";
import { createFilesystemStorageService } from "@remit/storage-service/filesystem";
import { eq, sql } from "drizzle-orm";
import { cascadeServicesOf } from "../cascade.js";
import type { AccountExportEvent } from "../events.js";
import { filesIn } from "../test-helpers/zip-reader.js";
import {
	type ProcessAccountExportDeps,
	processAccountExport,
} from "./account-export.js";

const NOW = 1700000000000;
const MESSAGE_COUNT = 3;

interface Tracked {
	readonly storage: StorageService;
	readonly maxOpen: () => number;
	readonly open: () => number;
	readonly reads: () => number;
}

const trackingOpenBodies = (
	storage: StorageService,
	onFirstRead: () => Promise<void> = async () => {},
): Tracked => {
	let open = 0;
	let max = 0;
	let reads = 0;
	return {
		maxOpen: () => max,
		open: () => open,
		reads: () => reads,
		storage: {
			...storage,
			retrieveMessageBodyStream: async (
				accountConfigId,
				accountId,
				messageId,
			) => {
				reads += 1;
				if (reads === 1) await onFirstRead();
				const body = await storage.retrieveMessageBodyStream(
					accountConfigId,
					accountId,
					messageId,
				);
				if (body === null) return null;
				open += 1;
				max = Math.max(max, open);
				body.once("close", () => {
					open -= 1;
				});
				return body;
			},
		},
	};
};

describe("processAccountExport over SQLite repositories and filesystem storage", () => {
	let directory: string;
	let close: () => Promise<void>;
	let repositories: ReturnType<typeof composeSqliteRepositories>;
	let databases: Awaited<ReturnType<typeof openSqliteDatabases>>;
	let storage: StorageService;
	const asked: SyncMessageBodyEvent[] = [];
	const bodyQueue: ProcessAccountExportDeps["bodyQueue"] = {
		send: async ({ body }) => {
			asked.push(body);
		},
	};

	const seedTenant = async (): Promise<{
		accountConfigId: string;
		accountExportRequestId: string;
	}> => {
		const accountConfig = await repositories.accountConfig.create({
			userId: "user000000000000000000001",
		});
		const { accountConfigId } = accountConfig;
		const accountId = `${accountConfigId}-acc`;
		const mailboxId = `${accountConfigId}-mbx`;
		await databases.app.insert(accountTable).values({
			accountId,
			accountConfigId,
			username: "u",
			email: "u@example.com",
			authType: "password",
			syncedServices: ["Mail"],
			imapHost: "imap.example.com",
			imapPort: 993,
			imapTls: true,
			imapStartTls: false,
			smtpPort: 587,
			isActive: true,
			connectionState: "authenticated",
			createdAt: NOW,
			updatedAt: NOW,
		});
		await databases.mail.insert(mailboxTable).values({
			mailboxId,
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
			lastMessageSyncAt: NOW,
			cursorState: MailboxCursorState.normal,
			createdAt: NOW,
			updatedAt: NOW,
		});
		for (let uid = 1; uid <= MESSAGE_COUNT; uid += 1) {
			const messageId = `${accountConfigId}-msg-${uid}`;
			await databases.mail.insert(messageTable).values({
				messageId,
				mailboxId,
				uid,
				sequenceNumber: uid,
				rfc822Size: 10,
				internalDate: NOW,
				envelopeId: `${messageId}-env`,
				rootBodyPartId: `${messageId}-root`,
				status: "active",
				syncStatus: "synced",
				category: "uncategorized",
				createdAt: NOW,
				updatedAt: NOW,
			});
			await storage.storeMessageBody({
				accountConfigId,
				accountId,
				messageId,
				content: Buffer.from(`Subject: message ${uid}\r\n\r\nbody`),
			});
		}
		const request = await repositories.accountExportRequest.create({
			accountConfigId,
			userId: accountConfig.userId,
			state: "Pending",
		});
		return {
			accountConfigId,
			accountExportRequestId: request.accountExportRequestId,
		};
	};

	/** The keys of every archive in storage for this account, whole or half. */
	const archivesOf = async ({
		accountConfigId,
	}: {
		accountConfigId: string;
	}): Promise<string[]> => {
		const root = join(directory, "storage");
		const names = await readdir(join(root, "exports", accountConfigId), {
			recursive: true,
		});
		return names
			.filter((name) => name.endsWith("export.zip"))
			.map((name) => `exports/${accountConfigId}/${name}`);
	};

	/** Puts something in the archive's place just before the worker writes it. */
	const storageBlockedBy = (
		block: (archivePath: string) => Promise<unknown>,
	): StorageService => ({
		...storage,
		storeExportArchiveStream: async (accountConfigId, archiveId, body) => {
			const path = join(
				directory,
				"storage",
				buildExportArchiveKey(accountConfigId, archiveId),
			);
			await mkdir(dirname(path), { recursive: true });
			await block(path);
			return storage.storeExportArchiveStream(accountConfigId, archiveId, body);
		},
	});

	/** Makes the database refuse, for one test, each change to `state`. */
	const refuseState = async (
		t: TestContext,
		state: "Ready" | "Failed",
		raise: string,
	): Promise<void> => {
		await databases.app.run(
			sql.raw(
				`CREATE TRIGGER refuse_state AFTER UPDATE ON account_export_request
				WHEN NEW.state = '${state}' BEGIN SELECT ${raise}; END`,
			),
		);
		t.after(() => databases.app.run(sql.raw("DROP TRIGGER refuse_state")));
	};

	before(async () => {
		directory = await mkdtemp(join(tmpdir(), "remit-account-export-"));
		databases = await openSqliteDatabases(createShippedSqliteFiles(directory));
		close = databases.close;
		repositories = composeSqliteRepositories(
			syncStores(databases, NODE_SQLITE_LIMITS),
			messageObjectsInMemory(),
		);
		storage = createFilesystemStorageService(join(directory, "storage"));
	});

	after(async () => {
		await close();
	});

	it("archives every body while holding one open at a time", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const tracked = trackingOpenBodies(storage);

		await processAccountExport(event, noopLogger, {
			services: cascadeServicesOf(repositories),
			storageService: tracked.storage,
			bodyQueue,
			bodyBatchSize: 1,
		});

		const request = await repositories.accountExportRequest.get(
			event.accountExportRequestId,
		);
		assert.equal(request.state, "Ready");
		assert.equal(tracked.maxOpen(), 1);
		assert.deepEqual(await archivesOf(event), [request.objectKey]);
	});

	it("holds a mail that arrives and one that moves while it runs", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const [inbox] = await databases.mail
			.select()
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, `${accountConfigId}-mbx`));
		const [mail] = await databases.mail
			.select()
			.from(messageTable)
			.where(eq(messageTable.messageId, `${accountConfigId}-msg-3`));
		assert.ok(inbox && mail);
		const tracked = trackingOpenBodies(storage, async () => {
			const mailboxId = `${accountConfigId}-new`;
			await databases.mail
				.insert(mailboxTable)
				.values({ ...inbox, mailboxId, fullPath: "New" });
			await databases.mail
				.update(messageTable)
				.set({ mailboxId })
				.where(eq(messageTable.messageId, mail.messageId));
			await databases.mail.insert(messageTable).values({
				...mail,
				messageId: `${accountConfigId}-msg-0`,
				mailboxId,
				uid: 4,
			});
			await storeBody(event, 0, Buffer.from("Subject: late\r\n\r\nbody"));
		});

		await run(event, tracked.storage);

		const { objectKey } = await requestOf(event);
		const files = filesIn(
			await readFile(join(directory, "storage", objectKey ?? "")),
		);
		const bodyOf = (uid: number) =>
			[...files].find(([name]) => name.endsWith(`-msg-${uid}.eml`))?.[1];
		assert.deepEqual([0, 1, 2, 3].map(bodyOf), [
			"Subject: late\r\n\r\nbody",
			"Subject: message 1\r\n\r\nbody",
			"Subject: message 2\r\n\r\nbody",
			"Subject: message 3\r\n\r\nbody",
		]);
		assert.equal(files.size, 5);
	});

	it("leaves no archive when the account config is deleted while it runs", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const tracked = trackingOpenBodies(storage, async () => {
			await repositories.accountConfig.update(event.accountConfigId, {
				state: "deleting",
				deletedAt: Date.now(),
			});
		});

		await processAccountExport(event, noopLogger, {
			services: cascadeServicesOf(repositories),
			storageService: tracked.storage,
			bodyQueue,
			bodyBatchSize: 1,
		});

		const request = await repositories.accountExportRequest.get(
			event.accountExportRequestId,
		);
		assert.notEqual(request.state, "Ready");
		assert.deepEqual(await archivesOf(event), []);
	});

	const filesOf = async (event: AccountExportEvent) => {
		const { objectKey } = await requestOf(event);
		return filesIn(await readFile(join(directory, "storage", objectKey ?? "")));
	};

	const mailRow = async (messageId: string) => {
		const [row] = await databases.mail
			.select()
			.from(messageTable)
			.where(eq(messageTable.messageId, messageId));
		assert.ok(row);
		return row;
	};

	it("says that nothing is missing when it holds every mail", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };

		await run(event);

		assert.equal((await requestOf(event)).missingMailCount, 0);
		assert.match(
			(await filesOf(event)).get("about-this-copy.txt") ?? "",
			/Mails in this copy: 3\nMails that are missing: 0\n\nIt has all mail that Remit had at that moment\.\nMail that Remit hadn't read from your mail server by then can be missing\nwithout being counted\. So can mail that came in later\.\n\nWhen Remit last read each account from your mail server:\nu@example\.com \| 2023-11-14 22:13 UTC\n$/,
		);
	});

	it("says how many mails are missing and which", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const mailboxId = `${accountConfigId}-mbx`;
		const { createdAt } = await requestOf(event);
		await repositories.threadMessage.create({
			accountConfigId,
			threadId: `${accountConfigId}-thread`,
			messageId: `${accountConfigId}-msg-2`,
			mailboxId,
			uid: 2,
			referenceOrder: 0,
			fromEmail: "anna@example.com",
			subject: "Notes\r\nof Monday",
			internalDate: NOW,
			sentDate: NOW,
			isRead: true,
			hasAttachment: false,
			hasStars: false,
			isDeleted: false,
		});
		for (const uid of [2, 3]) {
			await storage.deletePrefix(
				`accounts/${accountConfigId}/${accountConfigId}-acc/messages/${accountConfigId}-msg-${uid}/`,
			);
		}
		const [inbox] = await databases.mail
			.select()
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, mailboxId));
		assert.ok(inbox);
		const first = await mailRow(`${accountConfigId}-msg-1`);
		const { uri } = await storeBody(event, 1, Buffer.from("Subject: 1\r\n"));
		// The server has 10 mails in Big, a sync has read none of them, and one of
		// ours is on its way there. In Done, a sync could not save mail 7.
		await databases.mail.insert(mailboxTable).values([
			{
				...inbox,
				mailboxId: `${accountConfigId}-big`,
				fullPath: "Big",
				messageCount: 10,
			},
			{
				...inbox,
				mailboxId: `${accountConfigId}-done`,
				fullPath: "Done",
				messageCount: 2,
				initialSyncCompletedAt: NOW,
			},
		]);
		await databases.mail.insert(messageTable).values([
			{
				...first,
				messageId: `${accountConfigId}-moving`,
				mailboxId: `${accountConfigId}-big`,
				uid: 0,
				status: "moving",
				bodyStorageKey: uri,
			},
			{
				...first,
				messageId: `${accountConfigId}-saved`,
				mailboxId: `${accountConfigId}-done`,
				uid: 8,
				bodyStorageKey: uri,
			},
		]);
		await repositories.syncWarning.recordFailures(
			[7, 8].map((uid) => ({
				accountConfigId,
				accountId: `${accountConfigId}-acc`,
				mailboxId: `${accountConfigId}-done`,
				uidValidity: inbox.uidValidity,
				uid,
				stage: "Header" as const,
			})),
		);
		const [warning] = await repositories.syncWarning.listByMailboxId(
			`${accountConfigId}-done`,
		);
		assert.ok(warning);

		await run(event);

		assert.equal((await requestOf(event)).missingMailCount, 13);
		const files = await filesOf(event);
		assert.equal(files.size, 4);
		const askedAt = new Date(createdAt).toISOString();
		assert.deepEqual(files.get("about-this-copy.txt")?.split("\n"), [
			`A copy of your mail in Remit, asked for on ${askedAt.slice(0, 10)} ${askedAt.slice(11, 16)} UTC.`,
			"",
			"Mails in this copy: 3",
			"Mails that are missing: 13",
			"",
			"The missing mails are listed below, because Remit didn't have them, or their",
			"text, yet. Don't remove them from your mail server. Remit tries to get them",
			"from there again if it can sync the account, so ask for a new copy later.",
			"If a mail is still missing then, save it from your mail server yourself.",
			"It has all other mail that Remit had at that moment.",
			"Mail that Remit hadn't read from your mail server by then can be missing",
			"without being counted. So can mail that came in later.",
			"",
			"When Remit last read each account from your mail server:",
			"u@example.com | 2023-11-14 22:13 UTC",
			"",
			"u@example.com | INBOX | 2023-11-14 22:13 UTC | anna@example.com | Notes of Monday",
			"u@example.com | INBOX | a mail that Remit was just adding",
			"u@example.com | Big | up to 10 mails that Remit hadn't read from the mail server yet",
			`u@example.com | Done | a mail that Remit can't read since ${new Date(warning.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC, number 7 on the mail server`,
			"",
		]);
	});

	it("counts what Remit still has to read in a folder, also when a mail was just moved there", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const [inbox] = await databases.mail
			.select()
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, `${accountConfigId}-mbx`));
		assert.ok(inbox);
		const first = await mailRow(`${accountConfigId}-msg-1`);
		const { uri } = await storeBody(event, 1, Buffer.from("Subject: 1\r\n"));
		// The server had 10 mails in each when Remit had read up to number 20. One
		// of those is here, and number 21 was moved there after that.
		const folders = [
			["First", undefined, NOW],
			["Again", NOW - 1, NOW],
			["Done", NOW, NOW],
		] as const;
		for (const [
			fullPath,
			initialSyncCompletedAt,
			lastMessageSyncAt,
		] of folders) {
			const mailboxId = `${accountConfigId}-${fullPath}`;
			await databases.mail.insert(mailboxTable).values({
				...inbox,
				mailboxId,
				fullPath,
				messageCount: 10,
				highWaterMarkUid: 20,
				lastMessageSyncAt,
				initialSyncCompletedAt,
			});
			await databases.mail.insert(messageTable).values(
				[20, 21].map((uid) => ({
					...first,
					messageId: `${mailboxId}-${uid}`,
					mailboxId,
					uid,
					bodyStorageKey: uri,
				})),
			);
		}

		await run(event);

		assert.equal((await requestOf(event)).missingMailCount, 18);
		assert.deepEqual(
			(await filesOf(event))
				.get("about-this-copy.txt")
				?.split("\n")
				.filter((line) => line.includes("up to"))
				.sort(),
			["Again", "First"].map(
				(folder) =>
					`u@example.com | ${folder} | up to 9 mails that Remit hadn't read from the mail server yet`,
			),
		);
	});

	it("says when Remit last read each account, by the folder it read longest ago", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const [account] = await databases.app
			.select()
			.from(accountTable)
			.where(eq(accountTable.accountId, `${accountConfigId}-acc`));
		const [inbox] = await databases.mail
			.select()
			.from(mailboxTable)
			.where(eq(mailboxTable.mailboxId, `${accountConfigId}-mbx`));
		assert.ok(account && inbox);
		await databases.app.insert(accountTable).values({
			...account,
			accountId: `${accountConfigId}-new`,
			email: "new@example.com",
		});
		await databases.mail.insert(mailboxTable).values(
			[NOW - 24 * 60 * 60 * 1000, 0].map((lastMessageSyncAt) => ({
				...inbox,
				mailboxId: `${accountConfigId}-${lastMessageSyncAt}`,
				fullPath: `Folder ${lastMessageSyncAt}`,
				lastMessageSyncAt,
			})),
		);

		await run(event);

		assert.match(
			(await filesOf(event)).get("about-this-copy.txt") ?? "",
			/^u@example\.com \| 2023-11-13 22:13 UTC\nnew@example\.com \| not yet$/m,
		);
	});

	it("holds a mail that Remit copied, and nothing of a copy that failed", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const original = await mailRow(`${accountConfigId}-msg-1`);
		const { uri } = await storeBody(
			event,
			1,
			Buffer.from("Subject: twice\r\n"),
		);
		await databases.mail.insert(messageTable).values([
			{
				...original,
				messageId: `${accountConfigId}-copied`,
				uid: 11,
				bodyStorageKey: uri,
			},
			{
				...original,
				messageId: `${accountConfigId}-failed`,
				uid: 0,
				bodyStorageKey: uri,
				status: "deleted",
			},
			{
				...original,
				messageId: `${accountConfigId}-lost`,
				uid: 12,
				bodyStorageKey: `${uri}-gone`,
			},
		]);

		await run(event);

		const files = await filesOf(event);
		assert.equal(
			files.get(
				`accounts/${accountConfigId}-acc/INBOX/${accountConfigId}-copied.eml`,
			),
			"Subject: twice\r\n",
		);
		assert.equal(files.size, MESSAGE_COUNT + 2);
		assert.equal((await requestOf(event)).missingMailCount, 1);
	});

	const leftAlone: [string, UpdateAccountInput][] = [
		["no longer syncs mail", { syncedServices: ["Calendar"] }],
		["needs a new sign-in", { connectionState: "reauth_required" }],
		[
			"could not be read by its last sync",
			{ syncPhase: "error", lastError: "The mail server refused the password" },
		],
	];
	for (const [state, update] of leftAlone) {
		it(`leaves the mailbox alone when the account ${state}`, async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			const accountId = `${event.accountConfigId}-acc`;
			await repositories.account.update(accountId, update);
			await storage.deletePrefix(
				`accounts/${event.accountConfigId}/${accountId}/messages/${event.accountConfigId}-msg-2/`,
			);
			asked.length = 0;

			await run(event);

			assert.equal((await requestOf(event)).missingMailCount, 1);
			assert.match(
				(await filesOf(event)).get("about-this-copy.txt") ?? "",
				/^u@example\.com \| INBOX \| /m,
			);
			assert.deepEqual(asked, []);
		});
	}

	it("asks for the texts that are missing, so that a next copy has them", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		const { accountConfigId } = event;
		const { uri } = await storeBody(event, 1, Buffer.from("Subject: 1\r\n"));
		await databases.mail
			.update(messageTable)
			.set({ bodyStorageKey: uri })
			.where(eq(messageTable.messageId, `${accountConfigId}-msg-1`));
		const accountId = `${accountConfigId}-acc`;
		await storage.deletePrefix(`accounts/${accountConfigId}/${accountId}/`);
		asked.length = 0;

		await run(event);

		// The row of mail 1 says that its text is here, so its job has to look past it.
		assert.deepEqual(
			asked.map(({ eventId: _, timestamp: __, ...job }) => job),
			[
				{ force: true, uids: [1] },
				{ force: false, uids: [2] },
				{ force: false, uids: [3] },
			].map(({ force, uids }) => ({
				type: "SYNC_MESSAGE_BODY",
				accountId,
				mailboxId: `${accountConfigId}-mbx`,
				messageIds: uids.map((uid) => `${accountConfigId}-msg-${uid}`),
				force,
			})),
		);
	});

	const storeBody = (
		{ accountConfigId }: { accountConfigId: string },
		uid: number,
		content: Buffer,
	) =>
		storage.storeMessageBody({
			accountConfigId,
			accountId: `${accountConfigId}-acc`,
			messageId: `${accountConfigId}-msg-${uid}`,
			content,
		});

	// Large enough that the ZIP is still busy with the mail when the read stops.
	const cutBodyShort = async (
		event: { accountConfigId: string },
		uid: number,
	): Promise<void> => {
		const { uri } = await storeBody(event, uid, randomBytes(2 * 1024 * 1024));
		await truncate(new URL(uri), 1024 * 1024);
	};

	/** Runs a copy that must fail, and checks that nothing outlives it. */
	const failedCopy = async (
		t: TestContext,
		event: AccountExportEvent,
		deps: Partial<ProcessAccountExportDeps> = {},
	) => {
		const target = deps.storageService ?? storage;
		const store = t.mock.fn(target.storeExportArchiveStream);
		const tracked = trackingOpenBodies({
			...target,
			storeExportArchiveStream: store,
		});
		const error = await processAccountExport(event, noopLogger, {
			services: deps.services ?? cascadeServicesOf(repositories),
			storageService: tracked.storage,
			bodyQueue,
			bodyBatchSize: 1,
		}).then(
			() => assert.fail("the copy did not fail"),
			(reason) => reason,
		);

		assert.equal(
			store.mock.calls[0]?.arguments[2].closed,
			true,
			"the ZIP is still open",
		);
		assert.equal(tracked.open(), 0, "a mail body is still open");
		const { state, errorMessage } = await repositories.accountExportRequest.get(
			event.accountExportRequestId,
		);
		return { error, state, errorMessage, reads: tracked.reads() };
	};

	it("stops, cleans up and says Failed when the disk fills up", async (t) => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		// More than the streams between them can hold, so the ZIP waits on the disk.
		for (let uid = 1; uid <= MESSAGE_COUNT; uid += 1) {
			await storeBody(event, uid, randomBytes(2 * 1024 * 1024));
		}

		const copy = await failedCopy(t, event, {
			storageService: storageBlockedBy((path) => symlink("/dev/full", path)),
		});

		assert.equal(copy.error.code, "ENOSPC");
		assert.equal(copy.state, "Failed");
		assert.equal(copy.errorMessage, copy.error.message);
		assert.equal(copy.reads, 1);
		assert.deepEqual(await archivesOf(event), []);
	});

	for (const uid of [1, 2]) {
		it(`stops, cleans up and says Failed when mail ${uid} breaks off`, async (t) => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			await cutBodyShort(event, uid);

			const copy = await failedCopy(t, event);

			assert.equal(copy.error.message, "unexpected end of file");
			assert.equal(copy.state, "Failed");
			assert.equal(copy.errorMessage, "unexpected end of file");
			assert.equal(copy.reads, uid);
			assert.deepEqual(await archivesOf(event), []);
		});
	}

	it("says Failed with the first error when the half archive can't be removed", async (t) => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };

		const copy = await failedCopy(t, event, {
			storageService: storageBlockedBy((path) => mkdir(path)),
		});

		assert.equal(copy.state, "Failed");
		assert.match(copy.errorMessage ?? "", /^EISDIR/);
		assert.deepEqual(
			copy.error.errors.map(({ code }: { code: string }) => code),
			["EISDIR", "ERR_FS_EISDIR"],
		);
	});

	it("throws everything that went wrong when it can't say Failed either", async (t) => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		await refuseState(t, "Failed", "RAISE(ABORT, 'refused')");

		const copy = await failedCopy(t, event, {
			storageService: storageBlockedBy((path) => mkdir(path)),
		});

		assert.equal(copy.state, "Processing");
		const [store, removal, row, ...rest] = copy.error.errors;
		assert.equal(store.code, "EISDIR");
		assert.equal(removal.code, "ERR_FS_EISDIR");
		assert.match(row.cause.message, /refused/);
		assert.deepEqual(rest, []);
	});

	const run = (event: AccountExportEvent, storageService = storage) =>
		processAccountExport(event, noopLogger, {
			services: cascadeServicesOf(repositories),
			storageService,
			bodyQueue,
			bodyBatchSize: 1,
		});

	const requestOf = (event: AccountExportEvent) =>
		repositories.accountExportRequest.get(event.accountExportRequestId);

	it("leaves a finished copy as it is when its job comes again", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		await run(event);
		const ready = await requestOf(event);
		await cutBodyShort(event, 1);

		await run(event);

		assert.equal(ready.state, "Ready");
		assert.deepEqual(await requestOf(event), ready);
		assert.deepEqual(await archivesOf(event), [ready.objectKey]);
	});

	it("keeps the copy when the answer to Ready gets lost", async (t) => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		// FAIL, unlike ABORT, keeps what the statement already changed.
		await refuseState(t, "Ready", "RAISE(FAIL, 'answer lost')");

		await assert.rejects(run(event));

		const { state, objectKey } = await requestOf(event);
		assert.equal(state, "Ready");
		assert.deepEqual(await archivesOf(event), [objectKey]);
	});

	it("keeps the copy when its table of contents can't be removed", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };

		await assert.rejects(
			run(event, {
				...storage,
				deletePrefix: async () => {
					throw new Error("storage went away");
				},
			}),
			/storage went away/,
		);

		const { state, objectKey } = await requestOf(event);
		assert.equal(state, "Ready");
		assert.deepEqual(await archivesOf(event), [objectKey]);
	});

	it("removes its half archive when the database goes away while it copies", async () => {
		const event = { type: "AccountExport" as const, ...(await seedTenant()) };
		await cutBodyShort(event, 1);
		const rename = (from: string, to: string) =>
			databases.app.run(sql.raw(`ALTER TABLE ${from} RENAME TO ${to}`));
		const cut = trackingOpenBodies(storage, async () => {
			await rename("account_export_request", "unreachable");
		});

		const error = await run(event, cut.storage)
			.then(
				() => assert.fail("the copy did not fail"),
				(reason) => reason,
			)
			.finally(() => rename("unreachable", "account_export_request"));

		assert.deepEqual(await archivesOf(event), []);
		const [first, row, ...rest] = error.errors;
		assert.equal(first.message, "unexpected end of file");
		assert.match(row.cause.message, /no such table/);
		assert.deepEqual(rest, []);
	});

	for (const state of ["Processing", "Failed"] as const) {
		it(`makes the copy when an earlier run left it ${state}`, async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			await repositories.accountExportRequest.update(
				event.accountExportRequestId,
				{ state },
			);

			await run(event);

			const request = await requestOf(event);
			assert.equal(request.state, "Ready");
			assert.deepEqual(await archivesOf(event), [request.objectKey]);
		});
	}

	describe("old copies of the same person", () => {
		/** Another request of the person, with the files that a run of it left. */
		const otherCopy = async (
			{ accountConfigId }: { accountConfigId: string },
			change: UpdateAccountExportRequestInput,
			changedAt = Date.now(),
		): Promise<{
			event: AccountExportEvent;
			archive: string;
			leftovers: string[];
		}> => {
			const { accountExportRequestId } =
				await repositories.accountExportRequest.create({
					accountConfigId,
					userId: "user000000000000000000001",
					state: "Pending",
				});
			const [archive, ...leftovers] = await Promise.all(
				["run1", "run2", "run2-lists/contents-0"].map((run) =>
					storage.storeExportArchiveStream(
						accountConfigId,
						`${accountExportRequestId}-${run}`,
						Readable.from([Buffer.from(run)]),
					),
				),
			);
			await repositories.accountExportRequest.update(accountExportRequestId, {
				...change,
				...(change.state === "Ready" && { objectKey: archive }),
			});
			await databases.app
				.update(accountExportRequestTable)
				.set({ updatedAt: changedAt })
				.where(
					eq(
						accountExportRequestTable.accountExportRequestId,
						accountExportRequestId,
					),
				);
			return {
				event: {
					type: "AccountExport",
					accountConfigId,
					accountExportRequestId,
				},
				archive,
				leftovers,
			};
		};
		const kept = async (event: AccountExportEvent): Promise<string[]> => {
			const { objectKey } = await requestOf(event);
			return (await archivesOf(event)).filter((key) => key !== objectKey);
		};

		it("removes a copy past its expiresAt with everything of it", async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			await otherCopy(event, { state: "Ready", expiresAt: Date.now() - 1 });

			await run(event);

			assert.deepEqual(await kept(event), []);
		});

		for (const state of ["Pending", "Processing", "Failed", "Ready"] as const) {
			it(`keeps all files of a copy that is ${state} and not past its expiresAt`, async () => {
				const event = {
					type: "AccountExport" as const,
					...(await seedTenant()),
				};
				const { archive, leftovers } = await otherCopy(event, {
					state,
					...(state === "Ready" && { expiresAt: Date.now() + 60_000 }),
				});

				await run(event);

				assert.deepEqual(
					(await kept(event)).sort(),
					[archive, ...leftovers].sort(),
				);
			});
		}

		const DAY = 24 * 60 * 60 * 1000;

		for (const state of ["Pending", "Processing", "Failed"] as const) {
			it(`removes what a copy that stays ${state} left 30 days ago`, async () => {
				const event = {
					type: "AccountExport" as const,
					...(await seedTenant()),
				};
				await otherCopy(event, { state }, Date.now() - 30 * DAY);
				const { archive, leftovers } = await otherCopy(
					event,
					{ state },
					Date.now() - 29 * DAY,
				);

				await run(event);

				assert.deepEqual(
					(await kept(event)).sort(),
					[archive, ...leftovers].sort(),
				);
			});
		}

		for (const moment of ["after", "while"] as const) {
			it(`makes the whole copy when a try starts ${moment} its old files are removed`, async () => {
				const event = {
					type: "AccountExport" as const,
					...(await seedTenant()),
				};
				const old = await otherCopy(
					event,
					{ state: "Processing" },
					Date.now() - 30 * DAY,
				);
				let late: Promise<void> | undefined;
				await run(event, {
					...storage,
					deletePrefix: async (prefix) => {
						if (
							moment === "while" &&
							prefix.includes(old.event.accountExportRequestId)
						) {
							late ??= run(old.event);
						}
						await storage.deletePrefix(prefix);
					},
				});
				await (late ?? run(old.event));

				const { state, objectKey } = await requestOf(old.event);
				assert.equal(state, "Ready");
				assert.ok((await kept(event)).includes(objectKey ?? ""));
				assert.equal((await filesOf(old.event)).size, MESSAGE_COUNT + 1);
			});
		}

		it("leaves the copies of somebody else alone", async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			const other = { type: "AccountExport" as const, ...(await seedTenant()) };
			const { archive } = await otherCopy(other, {
				state: "Ready",
				expiresAt: Date.now() - 1,
			});

			await run(event);

			assert.ok((await archivesOf(other)).includes(archive));
		});

		it("keeps the files of a copy that is still being made while another gets ready", async () => {
			const slow = { type: "AccountExport" as const, ...(await seedTenant()) };
			const { accountConfigId } = slow;
			const { accountExportRequestId } =
				await repositories.accountExportRequest.create({
					accountConfigId,
					userId: "user000000000000000000001",
					state: "Pending",
				});
			const fast = { ...slow, accountExportRequestId };
			let whileBusy: string[] = [];
			const tracked = trackingOpenBodies(storage, async () => {
				await run(fast);
				whileBusy = await archivesOf(slow);
			});

			await run(slow, tracked.storage);

			assert.equal(whileBusy.length, 2);
			assert.deepEqual(
				(await archivesOf(slow)).sort(),
				[
					(await requestOf(slow)).objectKey,
					(await requestOf(fast)).objectKey,
				].sort(),
			);
		});
	});

	describe("two runs at the same time", () => {
		for (const outcome of ["finishes", "fails"] as const) {
			it(`keeps the first finished copy when the other run ${outcome}`, async () => {
				const event = {
					type: "AccountExport" as const,
					...(await seedTenant()),
				};
				let ready: Awaited<ReturnType<typeof requestOf>> | undefined;
				const slow = trackingOpenBodies(storage, async () => {
					await run(event);
					ready = await requestOf(event);
					if (outcome === "fails") await cutBodyShort(event, 1);
				});

				const slowRun = run(event, slow.storage);

				if (outcome === "fails") await assert.rejects(slowRun);
				else await slowRun;
				assert.equal(ready?.state, "Ready");
				assert.deepEqual(await requestOf(event), ready);
				assert.deepEqual(await archivesOf(event), [ready?.objectKey]);
			});
		}

		it("throws only the removal when the slower run can't remove its archive", async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			let ready: Awaited<ReturnType<typeof requestOf>> | undefined;
			const slow = trackingOpenBodies(storage, async () => {
				await run(event);
				ready = await requestOf(event);
			});

			await assert.rejects(
				run(event, {
					...slow.storage,
					storeExportArchiveStream: async (...args) => {
						const key = await storage.storeExportArchiveStream(...args);
						const path = join(directory, "storage", key);
						await unlink(path);
						await mkdir(path);
						return key;
					},
				}),
				{ code: "ERR_FS_EISDIR" },
			);

			assert.equal(ready?.state, "Ready");
			assert.deepEqual(await requestOf(event), ready);
			assert.ok((await archivesOf(event)).includes(ready?.objectKey ?? ""));
		});

		it("finishes the copy when the other run fails first", async () => {
			const event = { type: "AccountExport" as const, ...(await seedTenant()) };
			const slow = trackingOpenBodies(storage, async () => {
				await cutBodyShort(event, 1);
				await assert.rejects(run(event));
				assert.equal((await requestOf(event)).state, "Failed");
				await storeBody(event, 1, Buffer.from("Subject: whole\r\n\r\nbody"));
			});

			await run(event, slow.storage);

			const request = await requestOf(event);
			assert.equal(request.state, "Ready");
			assert.deepEqual(await archivesOf(event), [request.objectKey]);
		});
	});
});
