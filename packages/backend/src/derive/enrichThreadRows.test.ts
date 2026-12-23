import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
	AccountItem,
	AddressItem,
	LabelItem,
	MailboxItem,
	MessageItem,
	MessageLabelItem,
	ThreadMessageItem,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";
import { hasAbandonedDelete } from "@remit/data-ports/message-settlement";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import {
	type EnrichClient,
	enrichThreadRows as enrichThreadRowsFor,
} from "./enrichThreadRows.js";

const enrichThreadRows = (
	rows: ThreadMessageItem[],
	client: EnrichClient,
	accountConfigId: string,
) => enrichThreadRowsFor(rows, client, accountConfigId, "https://reader.test");

const threadRow = (
	threadMessageId: string,
	messageId: string,
	fromEmail?: string,
): ThreadMessageItem =>
	({
		threadMessageId,
		threadId: "th-1",
		messageId,
		accountConfigId: "acc-1",
		mailboxId: "mbx-1",
		fromEmail,
		sentDate: 1,
		isRead: true,
		hasAttachment: false,
		hasStars: false,
		isDeleted: false,
		createdAt: 1,
		updatedAt: 1,
	}) as unknown as ThreadMessageItem;

const ownership: Pick<
	EnrichClient,
	"account" | "accountSetting" | "mailbox" | "mailboxSpecialUse"
> = {
	accountSetting: { listByAccountConfig: async () => [] },
	mailboxSpecialUse: {
		findTrashMailboxIds: async () => ["mbx-trash"],
	},
	account: {
		listAllByAccountConfig: async () =>
			[{ accountId: "account-1" }] as AccountItem[],
	},
	mailbox: {
		get: async (accountId: string, mailboxIds: string[]) =>
			mailboxIds.map((mailboxId) => ({
				mailboxId,
				accountId,
			})) as MailboxItem[],
	},
};

const buildClient = (
	messageLabels: MessageLabelItem[],
	labels: LabelItem[],
	addresses: AddressItem[] = [],
): EnrichClient => ({
	message: { get: async () => [] as MessageItem[] },
	address: { getAddress: async () => addresses },
	messageLabel: {
		listByMessageIds: async (messageIds: string[]) =>
			messageLabels.filter((row) => messageIds.includes(row.messageId)),
	},
	label: {
		listByAccountConfig: async () => labels,
	},
	...ownership,
});

describe("enrichThreadRows — link", () => {
	test("opens a message in the inbox, and one in Trash in the Trash folder", async () => {
		const trashed = {
			...threadRow("tm-2", "msg-2"),
			mailboxId: "mbx-trash",
		};

		const links = await enrichThreadRows(
			[threadRow("tm-1", "msg-1"), trashed],
			buildClient([], []),
			"acc-1",
		);

		assert.deepEqual(
			links.map(({ link }) => link),
			[
				"https://reader.test/mail/inbox/th-1/msg-1",
				"https://reader.test/mail/mbx-trash/th-1/msg-2",
			],
		);
	});
});

describe("enrichThreadRows — labels", () => {
	test("attaches every label applied to a message", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const messageLabels = [
			{
				messageLabelId: "ml-1",
				messageId: "msg-1",
				labelId: "lbl-1",
				accountConfigId: "acc-1",
				createdAt: 1,
				updatedAt: 1,
			},
			{
				messageLabelId: "ml-2",
				messageId: "msg-1",
				labelId: "lbl-2",
				accountConfigId: "acc-1",
				createdAt: 1,
				updatedAt: 1,
			},
		] as unknown as MessageLabelItem[];
		const labels = [
			{
				labelId: "lbl-1",
				accountConfigId: "acc-1",
				name: "Receipts",
				normalizedName: "receipts",
				color: "Blue",
				createdAt: 1,
				updatedAt: 1,
			},
			{
				labelId: "lbl-2",
				accountConfigId: "acc-1",
				name: "Travel",
				normalizedName: "travel",
				color: "Green",
				createdAt: 1,
				updatedAt: 1,
			},
		] as unknown as LabelItem[];

		const [result] = await enrichThreadRows(
			rows,
			buildClient(messageLabels, labels),
			"acc-1",
		);

		assert.deepEqual(result?.labels?.map((l) => l.labelId).sort(), [
			"lbl-1",
			"lbl-2",
		]);
		assert.deepEqual(
			result?.labels?.find((l) => l.labelId === "lbl-1"),
			{ labelId: "lbl-1", name: "Receipts", color: "Blue" },
		);
	});

	test("omits labels entirely when the message has none", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const [result] = await enrichThreadRows(rows, buildClient([], []), "acc-1");
		assert.equal(result?.labels, undefined);
	});

	test("skips a MessageLabel row whose Label was deleted out from under it", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const messageLabels = [
			{
				messageLabelId: "ml-1",
				messageId: "msg-1",
				labelId: "gone",
				accountConfigId: "acc-1",
				createdAt: 1,
				updatedAt: 1,
			},
		] as unknown as MessageLabelItem[];

		const [result] = await enrichThreadRows(
			rows,
			buildClient(messageLabels, []),
			"acc-1",
		);
		assert.equal(result?.labels, undefined);
	});

	test("never cross-wires labels between rows for different messages", async () => {
		const rows = [threadRow("tm-1", "msg-1"), threadRow("tm-2", "msg-2")];
		const messageLabels = [
			{
				messageLabelId: "ml-1",
				messageId: "msg-1",
				labelId: "lbl-1",
				accountConfigId: "acc-1",
				createdAt: 1,
				updatedAt: 1,
			},
		] as unknown as MessageLabelItem[];
		const labels = [
			{
				labelId: "lbl-1",
				accountConfigId: "acc-1",
				name: "Receipts",
				normalizedName: "receipts",
				color: "Blue",
				createdAt: 1,
				updatedAt: 1,
			},
		] as unknown as LabelItem[];

		const [first, second] = await enrichThreadRows(
			rows,
			buildClient(messageLabels, labels),
			"acc-1",
		);
		assert.equal(first?.labels?.length, 1);
		assert.equal(second?.labels, undefined);
	});
});

describe("enrichThreadRows — spamReport", () => {
	test("projects spamReport straight from the Message row", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const client: EnrichClient = {
			message: {
				get: async () =>
					[
						{
							messageId: "msg-1",
							spamReport: { reportedAt: 1_700_000_000_000 },
						},
					] as unknown as MessageItem[],
			},
			address: { getAddress: async () => [] },
			messageLabel: { listByMessageIds: async () => [] },
			label: { listByAccountConfig: async () => [] },
			...ownership,
		};

		const [result] = await enrichThreadRows(rows, client, "acc-1");
		assert.deepEqual(result?.spamReport, { reportedAt: 1_700_000_000_000 });
	});

	test("omits spamReport when the Message has never been reported", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const [result] = await enrichThreadRows(rows, buildClient([], []), "acc-1");
		assert.equal(result?.spamReport, undefined);
	});
});

describe("enrichThreadRows — muted", () => {
	const SET_AT = 1_700_000_000_000;

	test("sets muted true from the batch-fetched Address's flags, no extra query", async () => {
		const fromEmail = "muted@example.com";
		const addressId = deriveAddressId("acc-1", fromEmail);
		const rows = [threadRow("tm-1", "msg-1", fromEmail)];
		const addresses = [
			{
				addressId,
				accountConfigId: "acc-1",
				flags: { muted: { value: true, setAt: SET_AT } },
			},
		] as unknown as AddressItem[];

		let addressCalls = 0;
		const client: EnrichClient = {
			message: { get: async () => [] as MessageItem[] },
			address: {
				getAddress: async () => {
					addressCalls += 1;
					return addresses;
				},
			},
			messageLabel: { listByMessageIds: async () => [] },
			label: { listByAccountConfig: async () => [] },
			...ownership,
		};

		const [result] = await enrichThreadRows(rows, client, "acc-1");
		assert.equal(result?.muted, true);
		assert.equal(addressCalls, 1);
	});

	test("defaults muted to false when the Address has no muted flag", async () => {
		const fromEmail = "not-muted@example.com";
		const addressId = deriveAddressId("acc-1", fromEmail);
		const rows = [threadRow("tm-1", "msg-1", fromEmail)];
		const addresses = [
			{ addressId, accountConfigId: "acc-1", flags: {} },
		] as unknown as AddressItem[];

		const [result] = await enrichThreadRows(
			rows,
			buildClient([], [], addresses),
			"acc-1",
		);
		assert.equal(result?.muted, false);
	});

	test("defaults muted to false when no Address row resolves", async () => {
		const rows = [threadRow("tm-1", "msg-1")];
		const [result] = await enrichThreadRows(rows, buildClient([], []), "acc-1");
		assert.equal(result?.muted, false);
	});
});

describe("enrichThreadRows — the mutation pair", () => {
	const withMessage = (message: Partial<MessageItem>): EnrichClient => ({
		message: {
			get: async () =>
				[{ messageId: "msg-1", ...message }] as unknown as MessageItem[],
		},
		address: { getAddress: async () => [] },
		messageLabel: { listByMessageIds: async () => [] },
		label: { listByAccountConfig: async () => [] },
		...ownership,
	});

	const project = async (message: Partial<MessageItem>) => {
		const [result] = await enrichThreadRows(
			[threadRow("tm-1", "msg-1")],
			withMessage(message),
			"acc-1",
		);
		return result;
	};

	test("projects the pair an abandoned delete leaves behind, and what it gave up on", async () => {
		const result = await project({
			status: MessageStatus.active,
			syncStatus: MessageSyncStatus.abandoned,
			abandonedMutation: MessageMutation.delete,
		});
		assert.equal(result?.status, MessageStatus.active);
		assert.equal(result?.syncStatus, MessageSyncStatus.abandoned);
		assert.equal(result?.abandonedMutation, MessageMutation.delete);
		assert.equal(
			hasAbandonedDelete({
				status: result?.status,
				syncStatus: result?.syncStatus,
				abandonedMutation: result?.abandonedMutation,
			}),
			true,
		);
	});

	// Issue #1229. Both give-ups leave the same `status`/`syncStatus` pair, so
	// the projection has to carry the third field or the client cannot tell a
	// move that handed back from a delete that was refused.
	test("projects a move that gave up as a move, never as a delete", async () => {
		const result = await project({
			status: MessageStatus.active,
			syncStatus: MessageSyncStatus.abandoned,
			abandonedMutation: MessageMutation.move,
		});
		assert.equal(result?.abandonedMutation, MessageMutation.move);
		assert.equal(
			hasAbandonedDelete({
				status: result?.status,
				syncStatus: result?.syncStatus,
				abandonedMutation: result?.abandonedMutation,
			}),
			false,
		);
	});

	test("projects a move mid-retry without calling it a give-up", async () => {
		const result = await project({
			status: MessageStatus.moving,
			syncStatus: MessageSyncStatus.failed,
		});
		assert.equal(result?.status, MessageStatus.moving);
		assert.equal(result?.syncStatus, MessageSyncStatus.failed);
		assert.equal(
			hasAbandonedDelete({
				status: result?.status,
				syncStatus: result?.syncStatus,
				abandonedMutation: result?.abandonedMutation,
			}),
			false,
		);
	});

	test("projects an ordinary inbound row", async () => {
		const result = await project({
			status: MessageStatus.active,
			syncStatus: MessageSyncStatus.pending,
		});
		assert.equal(result?.status, MessageStatus.active);
		assert.equal(result?.syncStatus, MessageSyncStatus.pending);
	});

	test("a row whose Message row is missing claims no mutation", async () => {
		const [result] = await enrichThreadRows(
			[threadRow("tm-1", "msg-1")],
			buildClient([], []),
			"acc-1",
		);
		assert.equal(
			hasAbandonedDelete({
				status: result?.status,
				syncStatus: result?.syncStatus,
				abandonedMutation: result?.abandonedMutation,
			}),
			false,
		);
	});
});
