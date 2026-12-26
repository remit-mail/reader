import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { deriveAutoMoved } from "@remit/backend/auto-moved";
import { attachmentsOf } from "@remit/backend/message-attachment-operations";
import {
	getMessageTextFor,
	readMessageText,
} from "@remit/backend/message-text-operations";
import { deriveSenderTrust } from "@remit/backend/sender-trust";
import {
	countOf as countOfSearch,
	labelScopeOf,
	readUnifiedThreads,
} from "@remit/backend/unified-threads";
import type {
	EnvelopeAddressItem,
	LabelItem,
	MessageItem,
	MessageReferenceItem,
	SentDateRange,
	ThreadMessageItem,
} from "@remit/data-ports";
import {
	MessageGoneFromServerError,
	MessagePlacementUnsettledError,
	MessageTextPendingError,
	NotFoundError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import { bareMessageId, deriveAddressId } from "@remit/data-ports/id";
import {
	AddressRole,
	MessageCategory,
	ReferenceType,
} from "@remit/domain-enums";
import {
	ownedMessages,
	readClassifierStats,
	sentDateRange,
	shownConnection,
} from "@remit/mailbox-service";
import { z } from "zod";
import type { McpDeps } from "./deps.js";
import { type MailContext, readMailContext } from "./mail-context.js";
import { TEXT_PART_LENGTH, textPart } from "./text-part.js";
import { asJson, refused, toolError } from "./tool-result.js";

/** The text of a whole page of a conversation, shared by its messages. */
const THREAD_TEXT_LENGTH = 40_000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 50;

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const READ_EXTERNAL = { ...READ_ONLY, openWorldHint: true } as const;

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
	.describe(
		"continuationToken of the previous page, sent with the same arguments. Without one in the answer there is no more.",
	);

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

const mailFilters = {
	accountId: z
		.string()
		.min(1)
		.optional()
		.describe("Only this mail account, from list_mailboxes"),
	label: z
		.string()
		.trim()
		.min(1)
		.optional()
		.describe("Only mail with this label: its name, or its labelId"),
	category: z
		.array(z.enum(MessageCategory))
		.min(1)
		.optional()
		.describe("Only mail in one of these categories"),
	unread: z.boolean().optional().describe("Only unread, or only read"),
	attachments: z
		.boolean()
		.optional()
		.describe("Only with, or only without, attachments"),
	muted: z
		.boolean()
		.optional()
		.describe("Only mail from muted senders, or none of it"),
	before,
	after,
	count: z
		.boolean()
		.optional()
		.describe("Also say how many conversations match, over all pages"),
	limit: pageSize,
	continuationToken,
	order,
};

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
	context: MailContext,
	row: ThreadMessageItem,
	message: MessageItem,
	detail: ScoreDetail,
) => ({
	threadId: row.threadId,
	messageId: row.messageId,
	...context.placeOf(row),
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

type Placed = { message: MessageItem; fromEmail: string | undefined };

const labelsOf = async (
	deps: McpDeps,
	{ labels }: MailContext,
	messageIds: string[],
) => {
	const messageLabels =
		await deps.client.messageLabel.listByMessageIds(messageIds);
	const labelById = new Map(labels.map((label) => [label.labelId, label]));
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
	context: MailContext,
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
			context,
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

type MailQuery = z.infer<z.ZodObject<typeof mailFilters>> & {
	query?: string;
	from?: string;
	subject?: string;
	starred?: boolean;
	mailboxId?: string;
};

type FoundMail = {
	rows?: ThreadMessageItem[];
	continuationToken?: string;
	count?: number;
};

const labelNamed = (
	{ labels }: MailContext,
	wanted: string,
): LabelItem | undefined =>
	labels.find(({ labelId }) => labelId === wanted) ??
	labels.find(({ name }) => name === wanted) ??
	labels.find(({ normalizedName }) => normalizedName === wanted.toLowerCase());

/**
 * The app's own list: every inbox, or wherever a star or a label reaches. Or one
 * folder, whichever it is.
 */
const readAppList = (
	deps: McpDeps,
	accountConfigId: string,
	args: MailQuery,
	sent: SentDateRange,
	label: LabelItem | undefined,
	{ sources }: MailContext,
): Promise<FoundMail> =>
	readUnifiedThreads(
		deps.client,
		accountConfigId,
		{
			starred: args.starred,
			searchText: args.query,
			from: args.from,
			subject: args.subject,
			accountId: args.accountId,
			wholeFolderId: args.mailboxId,
			labelId: label?.labelId,
			category: args.category,
			unread: args.unread,
			attachments: args.attachments,
			muted: args.muted,
			sent,
			order: args.order,
			limit: args.limit ?? DEFAULT_PAGE_SIZE,
			continuationToken: args.continuationToken,
			count: args.count === true,
			results: true,
		},
		sources,
	);

/** Every folder there is, Trash and muted ones too. */
const readEveryFolder = async (
	deps: McpDeps,
	accountConfigId: string,
	args: MailQuery,
	sent: SentDateRange,
	label: LabelItem | undefined,
	{ mailboxes }: MailContext,
): Promise<FoundMail> => {
	const mailboxIds =
		args.accountId === undefined
			? undefined
			: new Set(
					mailboxes
						.filter(({ accountId }) => accountId === args.accountId)
						.map(({ mailboxId }) => mailboxId),
				);
	// To the repository an empty set is no narrowing at all.
	if (mailboxIds?.size === 0) return { rows: [], count: 0 };
	const search = {
		...sent,
		query: args.query,
		from: args.from,
		subject: args.subject,
		label: label && (await labelScopeOf(deps.client, label.labelId)),
		category: args.category,
		unread: args.unread,
		starred: args.starred,
		attachments: args.attachments,
		muted: args.muted,
	};
	const [{ items, continuationToken }, count] = await Promise.all([
		deps.client.threadMessage.searchByDate(accountConfigId, search, {
			order: args.order ?? "desc",
			limit: args.limit ?? DEFAULT_PAGE_SIZE,
			continuationToken: args.continuationToken,
			mailboxIds,
			excludeDeleted: true,
		}),
		args.count
			? deps.client.threadMessage.countThreadsInScope(accountConfigId, search, {
					mailboxIds,
					excludeDeleted: true,
				})
			: undefined,
	]);
	return { rows: items, continuationToken, count };
};

const countOf = (
	{ query, from, subject, count: asked }: MailQuery,
	count = 0,
) => {
	if (!asked) return {};
	const { count: conversationCount, hasMoreThanCount } = countOfSearch(
		{ searchText: query, from, subject },
		count,
	);
	return {
		conversationCount,
		...(hasMoreThanCount && { conversationCountIs: "AtLeast" }),
	};
};

const findMail = async (
	deps: McpDeps,
	accountConfigId: string,
	args: MailQuery,
	reach: "AppList" | "EveryFolder",
): Promise<CallToolResult> => {
	const sent = sentDateRange(args);
	if (!sent.ok) return refused(sent.refusal);
	const context = await readMailContext(deps, accountConfigId);
	const { accounts, labels } = context;
	if (
		args.accountId &&
		!accounts.some(({ accountId }) => accountId === args.accountId)
	) {
		return toolError(
			`Account not found: ${args.accountId}. Use an accountId from list_mailboxes.`,
		);
	}
	const label = args.label ? labelNamed(context, args.label) : undefined;
	if (args.label && !label) {
		return toolError(
			`No label is called “${args.label}”. The labels are: ${labels.map(({ name }) => name).join(", ") || "none"}.`,
		);
	}
	const {
		rows = [],
		continuationToken,
		count,
	} = await (reach === "AppList" || args.mailboxId
		? readAppList(deps, accountConfigId, args, sent.value, label, context)
		: readEveryFolder(deps, accountConfigId, args, sent.value, label, context));
	const [found, labelsFor] = await Promise.all([
		withMessages(deps, rows),
		labelsOf(
			deps,
			context,
			rows.map((row) => row.messageId),
		),
	]);
	return asJson({
		...countOf(args, count),
		items: found.map(({ row, message }) => ({
			...toThreadRow(context, row, message, "Confident"),
			labels: labelsFor(row.messageId),
		})),
		continuationToken,
	});
};

type ReadText = Awaited<ReturnType<typeof readMessageText>>;

const NOT_FETCHED = {
	reason:
		"Not fetched from the mail server yet. get_message with fetchText true fetches it.",
};

/** The stored text of a message, or the reason that there is none to give now. */
const readTextOrReason = async (
	deps: McpDeps,
	accountConfigId: string,
	accountId: string | undefined,
	{ messageId, bodyStorageKey }: MessageItem,
	fetchText = false,
): Promise<ReadText | { reason: string }> => {
	if (!accountId || !(bodyStorageKey || fetchText)) return NOT_FETCHED;
	return readMessageText(
		deps.client,
		deps.apiConfig,
		accountConfigId,
		accountId,
		messageId,
	).catch((error: unknown) => {
		if (
			error instanceof MessageTextPendingError ||
			error instanceof MessagePlacementUnsettledError ||
			error instanceof MessageGoneFromServerError ||
			error instanceof UnrecoverableBodyError
		) {
			return { reason: error.message };
		}
		throw error;
	});
};

const bodyOf = (
	read: Pick<ReadText, "source" | "text"> | { reason: string },
	offset?: number,
	maxLength?: number,
) => {
	if ("reason" in read) {
		return { bodyAvailable: false, bodyUnavailableReason: read.reason };
	}
	const { text, length, ...more } = textPart(read.text, offset, maxLength);
	return {
		bodyAvailable: true,
		bodySource: read.source,
		bodyText: read.source === "None" ? null : text,
		bodyLength: length,
		...more,
	};
};

/**
 * The text of each message of a page, all of the same length at most. One is
 * read at a time, because each may take the memory the host has for a text.
 */
const threadBodies = async (
	deps: McpDeps,
	{ mailboxes }: MailContext,
	accountConfigId: string,
	messages: MessageItem[],
) => {
	const maxLength = Math.min(
		TEXT_PART_LENGTH,
		Math.floor(THREAD_TEXT_LENGTH / messages.length),
	);
	const accountIdOf = new Map(
		mailboxes.map(({ mailboxId, accountId }) => [mailboxId, accountId]),
	);
	const bodies: ReturnType<typeof bodyOf>[] = [];
	for (const message of messages) {
		const read = await readTextOrReason(
			deps,
			accountConfigId,
			accountIdOf.get(message.mailboxId),
			message,
		);
		bodies.push(bodyOf(read, 0, maxLength));
	}
	return bodies;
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
					connectionState: shownConnection(account).connectionState,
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
				"List messages the way the app does, newest first, a page at a time. Without mailboxId: the inboxes of all accounts together; with a label, mail in every other folder too, but not Trash; with starred, also not Junk or All Mail. search_threads looks in those too. So one call answers what is unread with a label over all accounts. With mailboxId: that one folder, Trash included. Muted accounts and folders are left out unless mailboxId names one. Each item is one message, with the link that opens it in the app; the messages of a conversation share a threadId.",
			inputSchema: {
				mailboxId: z
					.string()
					.min(1)
					.optional()
					.describe("Only this folder, from list_mailboxes"),
				starred: z.literal(true).optional().describe("Only starred mail"),
				...mailFilters,
			},
			annotations: READ_ONLY,
		},
		(args) => findMail(deps, accountConfigId, args, "AppList"),
	);

	server.registerTool(
		"search_threads",
		{
			description:
				"Search the user's mail in every folder of every account, Trash included, by free text or by any filter alone; narrow to one folder with mailboxId. Each item is one message, with the link that opens it in the app.",
			inputSchema: {
				query: z.string().trim().min(1).optional().describe("Free-text search"),
				from: z.string().optional().describe("Sender address or name"),
				subject: z.string().optional().describe("Text in the subject"),
				mailboxId: z.string().optional().describe("Restrict to one folder"),
				starred: z.boolean().optional().describe("Only starred, or only not"),
				...mailFilters,
			},
			annotations: READ_ONLY,
		},
		(args) => findMail(deps, accountConfigId, args, "EveryFolder"),
	);

	server.registerTool(
		"get_thread",
		{
			description: `Read one conversation, oldest message first: each message with its link, its text and ${PLACEMENT_FIELDS}. When truncated is true the text goes on: call get_message with that nextOffset as offset.`,
			inputSchema: {
				threadId: z.string().min(1).describe("Thread to fetch"),
				limit: pageSize,
				continuationToken,
			},
			annotations: READ_ONLY,
		},
		async (args) => {
			const [context, result] = await Promise.all([
				readMailContext(deps, accountConfigId),
				deps.client.threadMessage.listByThread(args.threadId, accountConfigId, {
					order: "asc",
					limit: args.limit ?? DEFAULT_PAGE_SIZE,
					continuationToken: args.continuationToken,
					excludeDeleted: true,
				}),
			]);
			const rows = await withMessages(deps, result.items);
			const [placement, bodies] = await Promise.all([
				placementOf(
					deps,
					context,
					accountConfigId,
					rows.map(({ row, message }) => ({
						message,
						fromEmail: row.fromEmail,
					})),
				),
				threadBodies(
					deps,
					context,
					accountConfigId,
					rows.map(({ message }) => message),
				),
			]);
			return asJson({
				items: rows.map(({ row, message }, index) => ({
					...toThreadRow(context, row, message, "All"),
					...placement[index],
					...bodies[index],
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
			description: `Read one message: its link, envelope, flags, text, attachments (open one with get_attachment), and ${PLACEMENT_FIELDS}. A message with only HTML gives the text made from it. When bodyAvailable is false, bodyUnavailableReason says why. When truncated is true the text goes on: call again with nextOffset as offset, which answers with the next part of the text alone. \`reply\` holds the inReplyTo and references to pass to create_outbox_message to reply in this message's thread; create_message_draft fills them in for you, with the quote.`,
			inputSchema: {
				messageId: z.string().min(1).describe("Message to read"),
				offset: z
					.number()
					.int()
					.min(0)
					.optional()
					.describe("nextOffset of the previous part of the text"),
				fetchText: z
					.boolean()
					.optional()
					.describe(
						"Fetch a text that is not here yet from the mail server. The call fails while that server can't be reached",
					),
			},
			annotations: READ_EXTERNAL,
		},
		async ({ messageId, offset, fetchText }) => {
			if (offset) {
				const { link, ...read } = await getMessageTextFor(
					deps.client,
					deps.apiConfig,
					accountConfigId,
					messageId,
				);
				return asJson({ messageId, link, ...bodyOf(read, offset) });
			}
			const [owned, context] = await Promise.all([
				ownedMessages(deps.client, [messageId], accountConfigId, "read"),
				readMailContext(deps, accountConfigId),
			]);
			if (!owned.ok) {
				throw new NotFoundError(`Message not found: ${messageId}`);
			}
			const read = await readTextOrReason(
				deps,
				accountConfigId,
				owned.value,
				await deps.client.message.get(messageId),
				fetchText,
			);
			// A fetch runs the filters, which can move the message.
			const row = await deps.client.threadMessage.findByMessageId(
				accountConfigId,
				messageId,
			);
			const description =
				"reason" in read
					? await deps.client.message.describe(messageId)
					: read.description;
			const [message] = description.message;
			const envelope = description.envelope[0];
			const addresses = description.envelopeAddress;
			const [placement] = await placementOf(deps, context, accountConfigId, [
				{
					message,
					fromEmail: addressesByRole(addresses, AddressRole.From)[0]?.email,
				},
			]);
			return asJson({
				messageId,
				threadId: row?.threadId,
				...(row && context.placeOf(row)),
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
				attachments: attachmentsOf(description.bodyPart),
				...placement,
				...bodyOf(read),
			});
		},
	);
};
