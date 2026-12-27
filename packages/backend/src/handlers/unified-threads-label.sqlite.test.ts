import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { MailboxSpecialUseValue } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	CanonicalMailboxRole,
	ConnectionState,
	LabelColor,
	MailboxCursorState,
	MailboxSpecialUse,
} from "@remit/domain-enums";
import {
	createSqliteRepositories,
	type MailboxRepo,
	messageObjectsInMemory,
	NODE_SQLITE_LIMITS,
} from "@remit/drizzle-service";
import {
	createShippedSqliteDb,
	sharedDatabases,
} from "@remit/drizzle-service/test-sqlite";
import type { RemitClient } from "../service/data-client.js";
import { writeAccountMuted } from "./account-overrides.js";
import { writeFolderRoleAppointment } from "./folder-role-appointments.js";
import { labelsWithUnread } from "./sidebar.js";
import {
	executeUnifiedThreadListing as executeUnifiedThreadListingFor,
	type UnifiedThreadClient,
	type UnifiedThreadParams,
} from "./unified-threads.js";

const ACCOUNT_CONFIG_ID = deriveAccountConfigId("cognito-sub-1639");
const NOW = 1_700_000_000_000;

const executeUnifiedThreadListing = (
	client: UnifiedThreadClient,
	accountConfigId: string,
	params: UnifiedThreadParams,
) =>
	executeUnifiedThreadListingFor(
		client,
		accountConfigId,
		params,
		"https://reader.test",
	);

let client: UnifiedThreadClient & RemitClient;
let close: () => void;

beforeEach(async () => {
	const store = createShippedSqliteDb();
	close = store.close;
	const repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
	await repos.accountConfig.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		userId: ACCOUNT_CONFIG_ID,
	});
	client = {
		accountConfig: repos.accountConfig,
		account: repos.account,
		accountSetting: repos.accountSetting,
		mailbox: repos.mailbox,
		mailboxSpecialUse: repos.mailboxSpecialUse,
		address: repos.address,
		message: repos.message,
		threadMessage: repos.threadMessage,
		label: repos.label,
		labelMailbox: repos.labelMailbox,
		messageLabel: repos.messageLabel,
	} as unknown as UnifiedThreadClient & RemitClient;
});

afterEach(() => {
	close();
});

const seedAccount = async (name: string): Promise<string> => {
	await ensureAccountConfig(client.accountConfig, ACCOUNT_CONFIG_ID);
	const account = await client.account.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		username: `${name}@example.com`,
		email: `${name}@example.com`,
		authType: AccountAuthType.Oauth,
		provider: "microsoft",
		syncedServices: [AccountService.Mail],
		imapHost: "outlook.office365.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	});
	return account.accountId;
};

const seedMailbox = async (
	accountId: string,
	fullPath: string,
	specialUse?: MailboxSpecialUseValue,
): Promise<string> => {
	const created = await client.mailbox.create({
		accountId,
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath,
		uidValidity: 1,
		uidNext: 2,
		highestModseq: "0",
		messageCount: 1,
		unseenCount: 1,
		deletedCount: 0,
		totalSize: 10,
		lastSyncUid: 1,
		highWaterMarkUid: 1,
		lastMessageSyncAt: NOW,
		cursorState: MailboxCursorState.normal,
		...(specialUse ? { specialUse: [specialUse] } : {}),
	} as Parameters<MailboxRepo["create"]>[0]);
	if (created.outcome !== "Created") throw new Error(`${fullPath} taken`);
	const { mailboxId } = created.mailbox;
	if (specialUse) await client.mailboxSpecialUse.create(mailboxId, specialUse);
	return mailboxId;
};

const seedThread = async (
	mailboxId: string,
	internalDate: number,
	hasStars = false,
): Promise<string> => {
	const messageId = randomUUID();
	await client.message.create({
		messageId,
		mailboxId,
		uid: 1,
		sequenceNumber: 1,
		rfc822Size: 10,
		internalDate,
		status: "active",
		syncStatus: "synced",
	});
	const threadId = randomUUID();
	await client.threadMessage.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		threadId,
		messageId,
		mailboxId,
		uid: 1,
		referenceOrder: 0,
		internalDate,
		sentDate: internalDate,
		subject: "priority mail",
		isRead: false,
		isDeleted: false,
		hasAttachment: false,
		hasStars,
	});
	return threadId;
};

const seedLabelledAccount = async (
	name: string,
	labelId: string,
	otherLabelId: string,
	at: number,
): Promise<{ accountId: string; inbox: string; labelled: string }> => {
	const accountId = await seedAccount(name);
	const inboxMailboxId = await seedMailbox(accountId, "INBOX");
	const labelMailboxId = await seedMailbox(
		accountId,
		`INBOX/${name}_remit/Priority`,
	);
	const otherMailboxId = await seedMailbox(
		accountId,
		`INBOX/${name}_remit/Later`,
	);
	await client.labelMailbox.put({
		labelId,
		accountId,
		mailboxId: labelMailboxId,
	});
	await client.labelMailbox.put({
		labelId: otherLabelId,
		accountId,
		mailboxId: otherMailboxId,
	});
	await seedThread(otherMailboxId, at + 2);
	return {
		accountId,
		inbox: await seedThread(inboxMailboxId, at + 1),
		labelled: await seedThread(labelMailboxId, at),
	};
};

describe("listing one label across every account (#1639)", () => {
	it("returns the label's folders in every non-muted account, newest first, and counts them", async () => {
		const priority = await client.label.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			name: "Priority",
			color: LabelColor.Default,
		});
		const later = await client.label.create({
			accountConfigId: ACCOUNT_CONFIG_ID,
			name: "Later",
			color: LabelColor.Default,
		});
		const a = await seedLabelledAccount(
			"a",
			priority.labelId,
			later.labelId,
			NOW,
		);
		const b = await seedLabelledAccount(
			"b",
			priority.labelId,
			later.labelId,
			NOW + 10,
		);
		const muted = await seedLabelledAccount(
			"c",
			priority.labelId,
			later.labelId,
			NOW + 20,
		);
		await writeAccountMuted(
			client.accountSetting,
			ACCOUNT_CONFIG_ID,
			await client.account.get(muted.accountId),
			{ value: true, setAt: NOW },
		);

		const response = await executeUnifiedThreadListing(
			client,
			ACCOUNT_CONFIG_ID,
			{
				labelId: priority.labelId,
				count: true,
				results: true,
			},
		);

		assert.deepEqual(
			(response.items ?? []).map((item) => [item.threadId, item.accountId]),
			[
				[b.labelled, b.accountId],
				[a.labelled, a.accountId],
			],
		);
		assert.equal(response.count, 2);

		const foreign = await executeUnifiedThreadListing(
			client,
			ACCOUNT_CONFIG_ID,
			{
				labelId: randomUUID(),
				count: true,
				results: true,
			},
		);
		assert.deepEqual(foreign.items, []);
		assert.equal(foreign.count, 0);
	});
});

describe("the lists over all folders and the Trash of an account", () => {
	const TRASH_BY = {
		"flagged by the server": (accountId: string) =>
			seedMailbox(accountId, "Bin", MailboxSpecialUse.Trash),
		"found by its name": (accountId: string) => seedMailbox(accountId, "Trash"),
		"chosen by the person": async (accountId: string) => {
			const chosen = await seedMailbox(accountId, "Old mail");
			await writeFolderRoleAppointment(
				client.accountSetting,
				ACCOUNT_CONFIG_ID,
				await client.account.get(accountId),
				CanonicalMailboxRole.Trash,
				chosen,
			);
			return chosen;
		},
	};

	for (const [how, seedTrash] of Object.entries(TRASH_BY)) {
		it(`leaves out a Trash ${how}, and keeps another folder called Trash`, async () => {
			const { labelId } = await client.label.create({
				accountConfigId: ACCOUNT_CONFIG_ID,
				name: "Priority",
				color: LabelColor.Default,
			});
			const accountId = await seedAccount("a");
			const trash = await seedTrash(accountId);
			const other = await seedMailbox(accountId, "Projects/Trash");
			for (const mailboxId of [trash, other]) {
				await client.labelMailbox.put({ labelId, accountId, mailboxId });
			}
			const discarded = await seedThread(trash, NOW, true);
			const kept = await seedThread(other, NOW + 1, true);
			const found = async (params: Partial<UnifiedThreadParams>) => {
				const { items, count } = await executeUnifiedThreadListing(
					client,
					ACCOUNT_CONFIG_ID,
					{ count: true, results: true, ...params },
				);
				return { threads: items?.map(({ threadId }) => threadId), count };
			};

			for (const list of [
				{ starred: true },
				{ searchText: "priority" },
				{ everywhere: true },
				{ labelId },
			]) {
				assert.deepEqual(
					await found(list),
					{ threads: [kept], count: 1 },
					JSON.stringify(list),
				);
			}
			const [label] = await labelsWithUnread(client, ACCOUNT_CONFIG_ID);
			assert.equal(label.unreadCount, 1);

			for (const inside of [{}, { searchText: "priority" }]) {
				assert.deepEqual(await found({ wholeFolderId: trash, ...inside }), {
					threads: [discarded],
					count: 1,
				});
			}
		});
	}
});
