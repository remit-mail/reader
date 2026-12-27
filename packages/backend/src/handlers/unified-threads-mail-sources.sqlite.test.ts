import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AccountItem } from "@remit/data-ports";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
	AccountAuthType,
	AccountService,
	ConnectionState,
	FromPlacement,
	MailboxCursorState,
	PlacementAction,
	PlacementConfidence,
	PlacementReason,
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
import type { Context } from "openapi-backend";
import { testApiConfig } from "../config/test-config.js";
import type { RemitClient } from "../service/data-client.js";
import { ThreadOperations } from "./thread.js";
import {
	executeUnifiedThreadListing as executeUnifiedThreadListingFor,
	type UnifiedThreadClient,
	type UnifiedThreadParams,
} from "./unified-threads.js";

const SUB = "cognito-sub-1181";
const ACCOUNT_CONFIG_ID = deriveAccountConfigId(SUB);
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

beforeEach(() => {
	const store = createShippedSqliteDb();
	close = store.close;
	const repos = createSqliteRepositories(
		sharedDatabases(store),
		NODE_SQLITE_LIMITS,
		messageObjectsInMemory(),
	);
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
		messageLabel: repos.messageLabel,
	} as unknown as UnifiedThreadClient & RemitClient;
});

afterEach(() => {
	close();
});

const seedAccountWithInboxThread = async (
	syncedServices: AccountItem["syncedServices"],
): Promise<{
	accountId: string;
	mailboxId: string;
	threadId: string;
	messageId: string;
}> => {
	const label = syncedServices.join("-");
	await ensureAccountConfig(client.accountConfig, ACCOUNT_CONFIG_ID);
	const account = await client.account.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		username: `${label}@example.com`,
		email: `${label}@example.com`,
		authType: AccountAuthType.Oauth,
		provider: "microsoft",
		syncedServices,
		imapHost: "outlook.office365.com",
		imapPort: 993,
		imapTls: true,
		imapStartTls: false,
		isActive: true,
		connectionState: ConnectionState.Authenticated,
	});
	const created = await client.mailbox.create({
		accountId: account.accountId,
		namespacePrefix: "",
		hierarchyDelimiter: "/",
		fullPath: "INBOX",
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
	} as Parameters<MailboxRepo["create"]>[0]);
	if (created.outcome !== "Created") throw new Error("INBOX path taken");
	const mailbox = created.mailbox;
	const messageId = randomUUID();
	await client.message.create({
		messageId,
		mailboxId: mailbox.mailboxId,
		uid: 1,
		sequenceNumber: 1,
		rfc822Size: 10,
		internalDate: NOW,
		status: "active",
		syncStatus: "synced",
	});
	const threadId = randomUUID();
	await client.threadMessage.create({
		accountConfigId: ACCOUNT_CONFIG_ID,
		threadId,
		messageId,
		mailboxId: mailbox.mailboxId,
		uid: 1,
		referenceOrder: 0,
		internalDate: NOW,
		sentDate: NOW,
		subject: `hello from ${label}`,
		isRead: false,
		isDeleted: false,
		hasAttachment: false,
		hasStars: true,
	});
	return {
		accountId: account.accountId,
		mailboxId: mailbox.mailboxId,
		threadId,
		messageId,
	};
};

const listThreadsAsCaller = async (
	mailboxId: string,
): Promise<{ items: Record<string, unknown>[] }> =>
	(await ThreadOperations.ThreadOperations_listThreads(
		{ request: { params: { mailboxId }, query: {} } } as unknown as Context,
		{
			client,
			config: testApiConfig(),
			identity: {
				kind: "user",
				accountConfigId: ACCOUNT_CONFIG_ID,
				sub: SUB,
				email: "caller@example.com",
			},
		},
	)) as { items: Record<string, unknown>[] };

const unifiedThreadIds = async ({
	searchText,
	starred = false,
}: Partial<UnifiedThreadParams> = {}): Promise<string[]> => {
	const response = await executeUnifiedThreadListing(
		client,
		ACCOUNT_CONFIG_ID,
		{
			starred: starred || undefined,
			searchText,
			count: false,
			results: true,
		},
	);
	return (response.items ?? []).map((item) => item.threadId).sort();
};

describe("a mail-off account in the unified surfaces (#1181)", () => {
	it("leaves the unified list and search, and its mailbox still opens directly", async () => {
		const mailOnly = await seedAccountWithInboxThread([AccountService.Mail]);
		const both = await seedAccountWithInboxThread([
			AccountService.Mail,
			AccountService.Calendar,
		]);
		const calendarOnly = await seedAccountWithInboxThread([
			AccountService.Calendar,
		]);
		const mailSources = [mailOnly.threadId, both.threadId].sort();

		assert.deepEqual(await unifiedThreadIds(), mailSources);
		assert.deepEqual(
			await unifiedThreadIds({ searchText: "hello" }),
			mailSources,
		);
		assert.deepEqual(await unifiedThreadIds({ starred: true }), mailSources);

		const opened = await listThreadsAsCaller(calendarOnly.mailboxId);
		assert.deepEqual(
			opened.items.map((item) => item.threadId),
			[calendarOnly.threadId],
		);
	});
});

describe("placementVerdict on a thread message", () => {
	it("projects the stored verdict and omits it when none was recorded", async () => {
		const judged = await seedAccountWithInboxThread([AccountService.Mail]);
		const unjudged = await seedAccountWithInboxThread([
			AccountService.Mail,
			AccountService.Calendar,
		]);
		const placementVerdict = {
			action: PlacementAction.MoveToInbox,
			confidence: PlacementConfidence.Unsure,
			fromPlacement: FromPlacement.Junk,
			reasons: [PlacementReason.NoConfidentSignal],
			dryRun: false,
			decidedAt: NOW,
		};
		await client.message.update(judged.messageId, { placementVerdict });

		const [judgedItem] = (await listThreadsAsCaller(judged.mailboxId)).items;
		assert.deepEqual(judgedItem?.placementVerdict, placementVerdict);

		const [unjudgedItem] = (await listThreadsAsCaller(unjudged.mailboxId))
			.items;
		assert.ok(unjudgedItem);
		assert.equal("placementVerdict" in unjudgedItem, false);
	});
});
