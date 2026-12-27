/**
 * The read-path body backfill must run the account's standing filters through
 * the filter config `createRemitClient` hands its BodySyncService (issues
 * #223, #298).
 *
 * These drive the composed client — `createRemitClient(...).bodySync` — rather
 * than `buildReadPathFilterConfig` alone, so dropping that wiring fails here.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type CreateMessageLabelInput,
	FILTER_NO_ACTION,
	type FilterItem,
	filterRuleFromClauses,
	type UpdateMessageInput,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { recordingQueue } from "@remit/data-ports/recording-queue";
import {
	FilterClauseField,
	FilterDisabledReason,
	FilterMatchOperator,
	FilterState,
} from "@remit/domain-enums";
import type { FilterMessage, IImapConnection } from "@remit/mailbox-service";
import type { SecretsService } from "@remit/secrets-service";
import type { StorageService } from "@remit/storage-service";
import {
	createRemitClient,
	type RemitClientRepositories,
} from "./create-remit-client.js";

const MESSAGE: FilterMessage = {
	from: "billing@stripe.com",
	fromName: "Stripe",
	subject: "Your receipt",
	text: "Thanks for your payment",
	listId: "",
	classifierScores: [],
};

const eml = (message: FilterMessage): Buffer =>
	Buffer.from(
		[
			`From: ${message.fromName} <${message.from}>`,
			"To: me@example.com",
			`Subject: ${message.subject}`,
			"Content-Type: text/plain",
			"",
			message.text,
		].join("\r\n"),
	);

/**
 * A sender filter. Its action is a label, which the fake MessageLabel
 * repository below records.
 */
const senderFilter: FilterItem = {
	filterId: "flt-stripe",
	accountConfigId: "cfg-1",
	name: "receipts",
	scope: "Standing",
	state: FilterState.Active,
	disabledReason: FilterDisabledReason.None,
	ruleChangedAt: 1,
	actionChangedAt: 1,
	rule: filterRuleFromClauses({
		matchOperator: FilterMatchOperator.Or,
		literalClauses: [
			{ field: FilterClauseField.From, value: "billing@stripe.com" },
		],
	}),
	priority: 0,
	stop: false,
	actionLabelId: "lbl-receipts",
	actionMailboxId: FILTER_NO_ACTION,
	createdAt: 1,
	updatedAt: 1,
};

const repositoriesWithFilter = (
	applied: CreateMessageLabelInput[] = [],
): RemitClientRepositories =>
	({
		account: { get: async () => [{ accountId: "acc-1" }] },
		filter: {
			listByAccountAndState: async () => [senderFilter],
			refreshExpiry: async (filter: FilterItem) => filter,
		},
		messageLabel: {
			apply: async (input: CreateMessageLabelInput) => {
				applied.push(input);
			},
		},
		message: {
			get: async (messageId: string) => ({
				messageId,
				mailboxId: "mb-inbox",
				uid: 1,
				internalDate: 2_000,
			}),
			update: async (messageId: string, input: UpdateMessageInput) => ({
				messageId,
				mailboxId: "mb-inbox",
				...input,
			}),
			setSearchText: async () => {},
		},
		threadMessage: {
			findAllByMessageId: async () => [
				{
					threadMessageId: "tm-1",
					sentDate: 1,
					mailboxId: "mb-inbox",
					isRead: false,
					isDeleted: false,
					hasStars: false,
					hasAttachment: false,
				},
			],
			update: async () => {},
		},
		address: {
			getAddress: async () => {
				throw new NotFoundError("Address not found");
			},
			incrementInboundCount: async () => {},
		},
		envelope: { listBodyParts: async () => [] },
		placementMove: {},
		outboxAttachment: {},
		mailboxSpecialUse: {
			findJunkMailbox: async () => null,
			findInboxMailbox: async () => ({
				mailboxId: "mb-inbox",
				fullPath: "INBOX",
			}),
		},
		labelMailbox: { listByLabel: async () => [] },
		syncWarning: {
			recordFailures: async () => {},
			listByMailboxId: async () => [],
			deleteMany: async () => {},
		},
	}) as unknown as RemitClientRepositories;

const storage = {
	storeMessageBody: async () => ({ uri: "s3://bodies/m-1" }),
	listBodyParts: async () => [],
} as unknown as StorageService;

const readBodyThroughClient = async (
	repositories: RemitClientRepositories,
	message: FilterMessage,
): Promise<void> => {
	const client = createRemitClient({
		repositories,
		storage,
		secrets: {} as unknown as SecretsService,
		classificationDefault: {
			get: async () => ({ value: { state: "None" }, source: "Config" }),
			put: async () => {},
			delete: async () => {},
		},
		spamPipeline: [{ name: "Inline", thresholds: { state: "Unset" } }],
		providers: async () => [],
		maxMailTextBytes: Number.POSITIVE_INFINITY,
		connectionScope: () => async () => {
			throw new Error("the read path under test opens no IMAP connection");
		},
		mailTransports: {
			imap: () => {
				throw new Error("the read path under test opens no IMAP transport");
			},
			smtp: () => {
				throw new Error("the read path under test opens no SMTP socket");
			},
		},
		queues: {
			sync: recordingQueue().fifo,
			accountFanout: recordingQueue(),
			smtp: recordingQueue(),
			messageManagement: recordingQueue(),
			body: recordingQueue(),
			calendar: recordingQueue(),
		},
	});
	const connection = {
		host: "imap.example.com",
		openBox: async () => {},
		fetchMessageBody: async () => eml(message),
	} as unknown as IImapConnection;

	await client.bodySync.fetchAndGetBody(
		"m-1",
		"acc-1",
		"cfg-1",
		{
			mailboxId: "mb-inbox",
			fullPath: "INBOX",
			uidValidity: 1,
			placement: "inbox",
			createdAt: 0,
		},
		async () => connection,
	);
};

describe("createRemitClient read-path filter config", () => {
	it("labels a message a standing filter matches on a read-path backfill", async () => {
		const applied: CreateMessageLabelInput[] = [];

		await readBodyThroughClient(repositoriesWithFilter(applied), MESSAGE);

		assert.deepEqual(
			applied.map(({ labelId, appliedByFilterId }) => ({
				labelId,
				appliedByFilterId,
			})),
			[{ labelId: "lbl-receipts", appliedByFilterId: "flt-stripe" }],
		);
	});

	it("leaves a message the filter does not match unlabelled", async () => {
		const applied: CreateMessageLabelInput[] = [];

		await readBodyThroughClient(repositoriesWithFilter(applied), {
			...MESSAGE,
			from: "status@example.com",
			fromName: "Status",
		});

		assert.deepEqual(applied, []);
	});
});
