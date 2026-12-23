import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { deriveAutoMoved } from "@remit/backend/auto-moved";
import { deriveSenderTrust } from "@remit/backend/sender-trust";
import type {
	BodyPartItem,
	EnvelopeAddressItem,
	MessageItem,
	MessageReferenceItem,
	ThreadMessageItem,
} from "@remit/data-ports";
import { NotFoundError } from "@remit/data-ports/errors";
import { bareMessageId, deriveAddressId } from "@remit/data-ports/id";
import { withTextFilesAttached } from "@remit/data-ports/message-parts";
import {
	AddressRole,
	ContentDisposition,
	MediaType,
	ReferenceType,
} from "@remit/domain-enums";
import {
	materializeBodyParts,
	ownedMessages,
	readClassifierStats,
	sentDateRange,
} from "@remit/mailbox-service";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { refused, toolError } from "./tool-result.js";

export const MAX_BODY_BYTES = 20 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 50;

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

const asJson = (value: unknown): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(value) }],
});

const pageSize = z
	.number()
	.int()
	.min(1)
	.max(MAX_PAGE_SIZE)
	.optional()
	.describe(
		`Page size, default ${DEFAULT_PAGE_SIZE}, at most ${MAX_PAGE_SIZE}`,
	);

const continuationToken = z
	.string()
	.optional()
	.describe("Opaque cursor from a previous response's continuationToken");

const order = z.enum(["asc", "desc"]).optional().describe("Sort order by date");

const before = z
	.string()
	.optional()
	.describe(
		"Only messages dated before this, an ISO 8601 date-time with zone offset such as 2026-08-13T00:00:00+02:00",
	);

const after = z
	.string()
	.optional()
	.describe(
		"Only messages dated at or after this, an ISO 8601 date-time with zone offset",
	);

type ScoreDetail = "All" | "Confident";

const classificationOf = (message: MessageItem, detail: ScoreDetail) => ({
	classificationState: message.classificationState,
	category: message.category,
	scores:
		detail === "All"
			? message.classifierScores
			: message.classifierScores.filter((score) => score.confident),
});

const authOf = ({ authResult }: MessageItem) => {
	if (authResult === undefined) return { state: "NotParsed" as const };
	const { dmarc, spf, dkim } = authResult;
	return { state: "Parsed" as const, dmarc, spf, dkim };
};

const toThreadRow = (
	row: ThreadMessageItem,
	message: MessageItem,
	detail: ScoreDetail,
) => ({
	threadId: row.threadId,
	messageId: row.messageId,
	mailboxId: row.mailboxId,
	subject: row.subject,
	fromName: row.fromName,
	fromEmail: row.fromEmail,
	sentDate: row.sentDate,
	snippet: row.snippet,
	isRead: row.isRead,
	hasAttachment: row.hasAttachment,
	hasStars: row.hasStars,
	classification: classificationOf(message, detail),
	auth: authOf(message),
});

const withMessages = async (deps: McpDeps, rows: ThreadMessageItem[]) => {
	const messages = new Map(
		(await deps.client.message.get(rows.map((row) => row.messageId))).map(
			(message) => [message.messageId, message],
		),
	);
	const missing = rows
		.map((row) => row.messageId)
		.filter((messageId) => !messages.has(messageId));
	if (missing.length > 0) {
		throw new NotFoundError(`Message not found: ${missing.join(", ")}`);
	}
	return rows.flatMap((row) => {
		const message = messages.get(row.messageId);
		return message === undefined ? [] : [{ row, message }];
	});
};

const toPage = async (
	deps: McpDeps,
	result: {
		items: ThreadMessageItem[];
		continuationToken?: string;
	},
	detail: ScoreDetail,
) => ({
	items: (await withMessages(deps, result.items)).map(({ row, message }) =>
		toThreadRow(row, message, detail),
	),
	continuationToken: result.continuationToken,
});

type Placed = { message: MessageItem; fromEmail: string | undefined };

const labelsOf = async (
	deps: McpDeps,
	accountConfigId: string,
	messageIds: string[],
) => {
	const messageLabels =
		await deps.client.messageLabel.listByMessageIds(messageIds);
	const labels = await Promise.all(
		[...new Set(messageLabels.map((applied) => applied.labelId))].map(
			(labelId) =>
				deps.client.label
					.get(accountConfigId, labelId)
					.catch((error: unknown) => {
						if (error instanceof NotFoundError) return undefined;
						throw error;
					}),
		),
	);
	const labelById = new Map(
		labels.flatMap((label) =>
			label === undefined ? [] : [[label.labelId, label] as const],
		),
	);
	return (messageId: string) =>
		messageLabels.flatMap((applied) => {
			const label = labelById.get(applied.labelId);
			return applied.messageId !== messageId || label === undefined
				? []
				: [{ labelId: label.labelId, name: label.name, color: label.color }];
		});
};

const placementOf = async (
	deps: McpDeps,
	accountConfigId: string,
	placed: Placed[],
) => {
	const addressIdOf = (fromEmail: string | undefined) =>
		fromEmail ? deriveAddressId(accountConfigId, fromEmail) : undefined;
	const addressIds = [
		...new Set(
			placed.flatMap(({ fromEmail }) => {
				const addressId = addressIdOf(fromEmail);
				return addressId === undefined ? [] : [addressId];
			}),
		),
	];
	const [addresses, labelsFor] = await Promise.all([
		addressIds.length === 0
			? []
			: deps.client.address.getAddress(accountConfigId, addressIds),
		labelsOf(
			deps,
			accountConfigId,
			placed.map(({ message }) => message.messageId),
		),
	]);
	const flagsByAddressId = new Map(
		addresses.map((address) => [address.addressId, address.flags]),
	);
	return placed.map(({ message, fromEmail }) => {
		const addressId = addressIdOf(fromEmail);
		const flags =
			addressId === undefined ? undefined : flagsByAddressId.get(addressId);
		const verdict = message.placementVerdict;
		return {
			spamVerdict: message.spamVerdict,
			spamCleared: message.spamCleared,
			placementVerdict:
				verdict === undefined
					? undefined
					: {
							action: verdict.action,
							fromPlacement: verdict.fromPlacement,
							reasons: verdict.reasons,
						},
			autoMoved: deriveAutoMoved(message),
			spamReport: message.spamReport,
			labels: labelsFor(message.messageId),
			sender: {
				trust: deriveSenderTrust(flags),
				blocked: flags?.blocked?.value === true,
				neverSpam: flags?.neverSpam?.value === true,
			},
		};
	});
};

const PLACEMENT_FIELDS =
	"why it sits where it does: the spam verdict (score, action, reasons, decidedBy, modelOutcome), Remit's placement verdict (action, fromPlacement, reasons) and autoMoved (the move Remit made, with the filterId when a filter made it), a user spam report and whether the user cleared it (spamCleared), labels, and the sender's trust (Vip, Wellknown or Unknown) with its blocked and neverSpam flags";

const addressesByRole = (addresses: EnvelopeAddressItem[], role: string) =>
	addresses
		.filter((address) => address.addressRole === role)
		.sort((left, right) => left.addressOrder - right.addressOrder)
		.map((address) => ({
			name: address.displayName,
			email: address.normalizedEmail,
		}));

const isPlainTextLeaf = (part: BodyPartItem): boolean =>
	!part.isMultipart &&
	part.mediaType === MediaType.Text &&
	part.mediaSubtype.toLowerCase() === "plain" &&
	part.disposition !== ContentDisposition.Attachment;

const truncateUtf8 = (text: string) => {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= MAX_BODY_BYTES)
		return { bodyText: text, truncated: false };
	return {
		bodyText: new TextDecoder("utf-8", { fatal: false }).decode(
			bytes.slice(0, MAX_BODY_BYTES),
		),
		truncated: true,
	};
};

const readPlainText = async (
	deps: McpDeps,
	accountConfigId: string,
	accountId: string,
	messageId: string,
	parts: BodyPartItem[],
) => {
	const texts = await Promise.all(
		parts
			.filter(isPlainTextLeaf)
			.map((part) =>
				deps.client.storage.retrieveBodyPart(
					accountConfigId,
					accountId,
					messageId,
					part.partPath,
				),
			),
	);
	const stored = texts.filter((text): text is Buffer => text !== null);
	if (stored.length === 0) return { bodyText: null };
	return truncateUtf8(stored.map((text) => text.toString("utf8")).join("\n\n"));
};

const replyHeaders = (
	messageIdValue: string | undefined,
	rows: MessageReferenceItem[],
): { inReplyTo?: string; references: string[] } => {
	const ofType = (type: string): string[] =>
		rows
			.filter((row) => row.referenceType === type)
			.sort((a, b) => a.referenceOrder - b.referenceOrder)
			.map((row) => bareMessageId(row.messageIdValue));
	const parentReferences = ofType(ReferenceType.References);
	const inherited =
		parentReferences.length > 0
			? parentReferences
			: ofType(ReferenceType.InReplyTo);
	const parent = messageIdValue ? bareMessageId(messageIdValue) : "";
	const references = [...new Set(inherited)].filter(
		(id) => id !== "" && id !== parent,
	);
	if (parent !== "") references.push(parent);
	return { inReplyTo: messageIdValue, references };
};

export const registerReadTools = (
	server: McpServer,
	deps: McpDeps,
	accountConfigId: string,
): void => {
	server.registerTool(
		"list_mailboxes",
		{
			description:
				"List the user's email accounts and the folders in each; use this to find the mailboxId other tools take.",
			inputSchema: {},
			annotations: READ_ONLY,
		},
		async () => {
			const accounts =
				await deps.client.account.listAllByAccountConfig(accountConfigId);
			const result = await Promise.all(
				accounts.map(async (account) => ({
					accountId: account.accountId,
					email: account.email,
					connectionState: account.connectionState,
					mailboxes: (
						await deps.client.mailbox.listAllByAccount(account.accountId)
					).map((mailbox) => ({
						mailboxId: mailbox.mailboxId,
						fullPath: mailbox.fullPath,
						specialUse: mailbox.specialUse ?? [],
						messageCount: mailbox.messageCount,
						unseenCount: mailbox.unseenCount,
					})),
				})),
			);
			return asJson({ accounts: result });
		},
	);

	server.registerTool(
		"list_threads",
		{
			description:
				"List the messages in one folder, newest first, a page at a time; before and after narrow it to a date range.",
			inputSchema: {
				mailboxId: z.string().min(1).describe("Folder from list_mailboxes"),
				before,
				after,
				limit: pageSize,
				continuationToken,
				order,
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const sent = sentDateRange(args);
			if (!sent.ok) return refused(sent.refusal);
			return asJson(
				await toPage(
					deps,
					await deps.client.threadMessage.searchByDate(
						accountConfigId,
						sent.value,
						{
							order: args.order ?? "desc",
							limit: args.limit ?? DEFAULT_PAGE_SIZE,
							continuationToken: args.continuationToken,
							mailboxIds: new Set([args.mailboxId]),
							excludeDeleted: true,
						},
					),
					"Confident",
				),
			);
		},
	);

	server.registerTool(
		"search_threads",
		{
			description:
				"Search the user's mail by free text, with optional sender, subject, state and date filters; narrow to one folder with mailboxId.",
			inputSchema: {
				query: z.string().trim().min(1).describe("Free-text search"),
				from: z.string().optional().describe("Sender address or name"),
				subject: z.string().optional().describe("Text in the subject"),
				mailboxId: z.string().optional().describe("Restrict to one folder"),
				unread: z.boolean().optional().describe("Only unread, or only read"),
				starred: z.boolean().optional().describe("Only starred"),
				attachments: z
					.boolean()
					.optional()
					.describe("Only with, or only without, attachments"),
				before,
				after,
				limit: pageSize,
				continuationToken,
				order,
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const sent = sentDateRange(args);
			if (!sent.ok) return refused(sent.refusal);
			return asJson(
				await toPage(
					deps,
					await deps.client.threadMessage.searchByDate(
						accountConfigId,
						{
							...sent.value,
							query: args.query,
							from: args.from,
							subject: args.subject,
							unread: args.unread,
							starred: args.starred,
							attachments: args.attachments,
						},
						{
							order: args.order ?? "desc",
							limit: args.limit ?? DEFAULT_PAGE_SIZE,
							continuationToken: args.continuationToken,
							mailboxIds: args.mailboxId
								? new Set([args.mailboxId])
								: undefined,
							excludeDeleted: true,
						},
					),
					"Confident",
				),
			);
		},
	);

	server.registerTool(
		"get_thread",
		{
			description: `Fetch the messages of one conversation, oldest first, at envelope level, each with ${PLACEMENT_FIELDS}.`,
			inputSchema: {
				threadId: z.string().min(1).describe("Thread to fetch"),
				limit: pageSize,
				continuationToken,
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const result = await deps.client.threadMessage.listByThread(
				args.threadId,
				accountConfigId,
				{
					order: "asc",
					limit: args.limit ?? DEFAULT_PAGE_SIZE,
					continuationToken: args.continuationToken,
					excludeDeleted: true,
				},
			);
			const rows = await withMessages(deps, result.items);
			const placement = await placementOf(
				deps,
				accountConfigId,
				rows.map(({ row, message }) => ({ message, fromEmail: row.fromEmail })),
			);
			return asJson({
				items: rows.map(({ row, message }, index) => ({
					...toThreadRow(row, message, "All"),
					...placement[index],
				})),
				continuationToken: result.continuationToken,
			});
		},
	);

	server.registerTool(
		"classifier_stats",
		{
			description:
				"Count what the classifier decided for mail that arrived on or after a date: messages examined, messages per category, confident scores per label, and how often the user corrected it.",
			inputSchema: {
				since: z
					.string()
					.min(1)
					.describe(
						"Start of the window, an ISO 8601 date-time with zone offset, such as 2026-11-01T00:00:00+01:00",
					),
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const stats = await readClassifierStats(
				deps.client,
				accountConfigId,
				args.since,
			);
			if (!stats.ok) return toolError(`${stats.message}.`);
			return asJson(stats.value);
		},
	);

	server.registerTool(
		"get_message",
		{
			description: `Read one message: envelope, flags, attachment metadata, its plain-text body up to ${MAX_BODY_BYTES / 1024} KB, and ${PLACEMENT_FIELDS}. \`reply\` holds the inReplyTo and references to pass to create_outbox_message to reply in this message's thread.`,
			inputSchema: {
				messageId: z.string().min(1).describe("Message to read"),
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const owned = await ownedMessages(
				deps.client,
				[args.messageId],
				accountConfigId,
				"read",
			);
			if (!owned.ok) {
				throw new NotFoundError(`Message not found: ${args.messageId}`);
			}
			const accountId = owned.value;
			const message = await deps.client.message.get(args.messageId);
			const description = await deps.client.message.describe(args.messageId);
			const materialized = await materializeBodyParts(deps.client.bodySync, {
				accountConfigId,
				accountId,
				mailboxId: message.mailboxId,
				messageId: message.messageId,
				uid: message.uid,
				bodyStorageKey: message.bodyStorageKey,
				cue: deps.client.bodySyncQueue,
				logger: deps.logger,
			});
			const bodyAvailable =
				Boolean(message.bodyStorageKey) && materialized.ready;
			const envelope = description.envelope[0];
			const addresses = description.envelopeAddress;
			const bodyParts = withTextFilesAttached(description.bodyPart);
			const [placement] = await placementOf(deps, accountConfigId, [
				{
					message,
					fromEmail: addressesByRole(addresses, AddressRole.From)[0]?.email,
				},
			]);
			return asJson({
				messageId: message.messageId,
				mailboxId: message.mailboxId,
				date: envelope?.dateValue ?? message.internalDate,
				subject: envelope?.subject,
				from: addressesByRole(addresses, AddressRole.From),
				to: addressesByRole(addresses, AddressRole.To),
				cc: addressesByRole(addresses, AddressRole.Cc),
				replyTo: addressesByRole(addresses, AddressRole.ReplyTo),
				reply: replyHeaders(
					envelope?.messageIdValue,
					description.messageReference,
				),
				flags: description.messageFlag.map((flag) => flag.flagName),
				attachments: bodyParts
					.filter(
						(part) =>
							!part.isMultipart &&
							part.disposition === ContentDisposition.Attachment,
					)
					.map((part) => ({
						filename: part.dispositionFilename,
						mediaType: `${part.mediaType}/${part.mediaSubtype}`.toLowerCase(),
						sizeOctets: part.sizeOctets,
					})),
				...placement,
				bodyAvailable,
				...(bodyAvailable
					? await readPlainText(
							deps,
							accountConfigId,
							accountId,
							message.messageId,
							bodyParts,
						)
					: {}),
			});
		},
	);
};
