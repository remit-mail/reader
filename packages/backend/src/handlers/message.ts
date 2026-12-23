import type {
	BodyPartResponse,
	BulkMessageInput,
	BulkUpdateFlagsInput,
	DescribeMessageResponse,
	EnvelopeAddressResponse,
	EnvelopeResponse,
	MessageBulkOperationResult,
	UpdateFlagsInput,
	UpdateMessageLabelsInput,
} from "@remit/api-openapi-types";
import type { MailboxItem } from "@remit/data-ports";
import {
	ForbiddenError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import { isEncapsulatedMessage } from "@remit/data-ports/message-parts";
import {
	ContentDisposition,
	MediaType,
	MessageCategory,
	SenderTrust,
} from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	guardConnectionCursor,
	isCursorRebuildNeeded,
	isMessageBodySyncBroken,
	MailboxCursorPausedError,
	type MovedMessage,
	materializeBodyParts,
	moveMessagesTo,
	ownedMessages,
	readMessageBody,
	resolveFolderPlacement,
	settledFolder,
} from "@remit/mailbox-service";
import {
	isStorageNotFoundError as isStorageNotFoundErrorFromService,
	parseStorageUri,
} from "@remit/storage-service";
import type { Context } from "openapi-backend";
import { deriveAutoMoved } from "../derive/autoMoved.js";
import {
	type ContentSigner,
	getContentSigner,
} from "../derive/contentSignature.js";
import { buildContentUrl } from "../derive/contentUrl.js";
import { messageLinker } from "../derive/messageLink.js";
import { deriveSenderTrust } from "../derive/senderTrust.js";
import {
	getMessageTextFor,
	getRawMessageFor,
	notSpamFor,
	reportSpamFor,
	UNREADABLE_BODY,
	updateFlagsFor,
	updateMessageFlagsFor,
	updateMessageLabelsFor,
} from "../service/message-action-operations.js";
import type { QueueName } from "../service/queues.js";
import { unwrap } from "../service/refusal.js";
import type {
	HandlerContext,
	MessageBulkOperationIds,
	MessageOperationIds,
	OperationHandler,
} from "../types.js";

export {
	GENERIC_FAILURE_REASON,
	settleSpamReportBulk,
} from "../service/message-action-operations.js";

export const isStorageNotFoundError = (error: unknown): boolean =>
	isStorageNotFoundErrorFromService(error);

/**
 * Extract the accountConfigId + accountId segments from a bodyStorageKey URI
 * such as
 * `s3://bucket/accounts/{accountConfigId}/{accountId}/messages/{messageId}/body.eml`.
 * Returns null when the URI shape doesn't match — caller falls back to the
 * slow path without writing a parsed-body cache.
 */
export const extractAccountIdsFromBodyKey = (
	uri: string,
): { accountConfigId: string; accountId: string } | null => {
	const parsed = parseStorageUri(uri);
	const match = parsed.storageKey.match(
		/^accounts\/([^/]+)\/([^/]+)\/messages\//,
	);
	if (!match) return null;
	return { accountConfigId: match[1], accountId: match[2] };
};

/**
 * Map a list of stored `BodyPart` rows to API `BodyPartResponse` objects,
 * populating `contentUrl` from the CloudFront distribution domain. Pure
 * function so the URL-construction contract can be pinned in tests without
 * standing up the full handler. The contract requires every `contentUrl`
 * to be a real URL (#299), so the API refuses to start without the domain.
 */
export interface BodyPartLike {
	bodyPartId: string;
	mediaType: string;
	mediaSubtype: string;
	sizeOctets: number;
	disposition?: string;
	dispositionFilename?: string;
	isMultipart: boolean;
	contentId?: string;
	partPath: string;
}

const MEDIA_TYPE_VALUES: ReadonlySet<string> = new Set(
	Object.values(MediaType),
);
const CONTENT_DISPOSITION_VALUES: ReadonlySet<string> = new Set(
	Object.values(ContentDisposition),
);

export const isMediaType = (
	value: unknown,
): value is BodyPartResponse["mediaType"] =>
	typeof value === "string" && MEDIA_TYPE_VALUES.has(value);

export const isContentDisposition = (
	value: unknown,
): value is NonNullable<BodyPartResponse["disposition"]> =>
	typeof value === "string" && CONTENT_DISPOSITION_VALUES.has(value);

const assertMediaType = (
	value: string,
	bodyPartId: string,
): BodyPartResponse["mediaType"] => {
	if (!isMediaType(value)) {
		throw new Error(
			`Invalid mediaType "${value}" on BodyPart ${bodyPartId}; expected one of ${[...MEDIA_TYPE_VALUES].join(", ")}`,
		);
	}
	return value;
};

const assertDisposition = (
	value: string | undefined,
	bodyPartId: string,
): BodyPartResponse["disposition"] => {
	if (value === undefined) return undefined;
	if (!isContentDisposition(value)) {
		throw new Error(
			`Invalid disposition "${value}" on BodyPart ${bodyPartId}; expected one of ${[...CONTENT_DISPOSITION_VALUES].join(", ")}`,
		);
	}
	return value;
};

export const FORWARDED_MESSAGE_FILENAME = "Forwarded message.eml";

const responseFilename = (part: BodyPartLike): string | undefined => {
	if (part.dispositionFilename !== undefined) return part.dispositionFilename;
	return isEncapsulatedMessage(part) ? FORWARDED_MESSAGE_FILENAME : undefined;
};

export const buildBodyPartResponses = (
	parts: readonly BodyPartLike[],
	context: {
		contentDeliveryDomain: string;
		accountConfigId: string;
		accountId: string;
		messageId: string;
		sign?: ContentSigner;
	},
): BodyPartResponse[] => {
	return parts.map((part) => ({
		bodyPartId: part.bodyPartId,
		partPath: part.partPath,
		mediaType: assertMediaType(part.mediaType, part.bodyPartId),
		mediaSubtype: part.mediaSubtype,
		sizeOctets: part.sizeOctets,
		disposition: assertDisposition(part.disposition, part.bodyPartId),
		dispositionFilename: responseFilename(part),
		isMultipart: part.isMultipart,
		contentId: part.contentId,
		contentUrl: buildContentUrl({
			domain: context.contentDeliveryDomain,
			accountConfigId: context.accountConfigId,
			accountId: context.accountId,
			messageId: context.messageId,
			partPath: part.partPath,
			sign: context.sign,
		}),
	}));
};

export const MessageOperations = {
	MessageOperations_describeMessage: async (
		context: Context,
		ctx: HandlerContext<"sync" | "messageManagement" | "body">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageId } = context.request.params as { messageId: string };
		const client = ctx.client;
		const ownedAccountId = unwrap(
			await ownedMessages(client, [messageId], accountConfigId, "read"),
		);
		const description = await client.message.describe(messageId);

		const message = description.message[0];
		const envelope = description.envelope[0];
		const [threadMessage, linkTo] = await Promise.all([
			client.threadMessage.findByMessageId(accountConfigId, messageId),
			messageLinker(client, ctx.config.publicOrigin, accountConfigId),
		]);

		const autoMoved = deriveAutoMoved(message);

		// Labels applied to this message (issue #26) — filter-, organize-, and
		// manually-applied alike. A message rarely carries more than a handful, so
		// a `get` per label id (not a batch fetch) is the whole cost.
		const messageLabelRows = await client.messageLabel.listByMessageId(
			message.messageId,
		);
		const labels = await Promise.all(
			messageLabelRows.map(async (row) => {
				const label = await client.label.get(accountConfigId, row.labelId);
				return { labelId: label.labelId, name: label.name, color: label.color };
			}),
		);

		// Not typed against the generated `MessageSummaryResponse`: `labels` is a
		// new field on it in this same PR, and that package publishes separately
		// from this repo — a local-codegen-only field would fail
		// `check-consumer-typecheck`/`release:dry-run`, which resolve generated
		// `@remit/*` packages off the registry, not the local `build/` output.
		const messageSummary = {
			messageId: message.messageId,
			mailboxId: message.mailboxId,
			uid: message.uid,
			rfc822Size: message.rfc822Size,
			internalDate: message.internalDate,
			messageIdHeader: threadMessage?.messageIdHeader,
			authenticity: message.authenticity,
			status: message.status,
			syncStatus: message.syncStatus,
			abandonedMutation: message.abandonedMutation,
			spamVerdict: message.spamVerdict,
			spamCleared: message.spamCleared,
			...(threadMessage ? { link: linkTo(threadMessage) } : {}),
			...(autoMoved ? { autoMoved } : {}),
			...(labels.length > 0 ? { labels } : {}),
			...(message.spamReport ? { spamReport: message.spamReport } : {}),
		};

		// Batch-fetch the resolved Address rows so each EnvelopeAddressResponse can
		// carry the sender-level `flags` map. Without this the From-line UI would
		// need a second round-trip to render trust state on every message open.
		const uniqueAddressIds = Array.from(
			new Set(description.envelopeAddress.map((a) => a.addressId)),
		);
		const addresses = uniqueAddressIds.length
			? await client.address.getAddress(accountConfigId, uniqueAddressIds)
			: [];
		const flagsByAddressId = new Map(
			addresses.map((a) => [a.addressId, a.flags]),
		);

		const groupedAddresses = description.envelopeAddress.reduce(
			(acc, addr) => {
				const role = addr.addressRole;
				if (!acc[role]) acc[role] = [];
				acc[role].push({
					addressId: addr.addressId,
					displayName: addr.displayName,
					normalizedEmail: addr.normalizedEmail,
					addressRole: addr.addressRole,
					addressOrder: addr.addressOrder,
					flags: flagsByAddressId.get(addr.addressId),
				});
				return acc;
			},
			{} as Record<string, EnvelopeAddressResponse[]>,
		);

		const fromAddress = groupedAddresses.from?.[0];
		const fromFlags = fromAddress
			? flagsByAddressId.get(fromAddress.addressId)
			: undefined;
		const senderTrust = fromAddress
			? deriveSenderTrust(fromFlags)
			: SenderTrust.Unknown;

		const envelopeResponse: EnvelopeResponse = {
			messageId: envelope?.messageId ?? messageId,
			date: envelope?.dateValue ?? message.internalDate,
			subject: envelope?.subject,
			messageIdValue: envelope?.messageIdValue,
			from: groupedAddresses.from ?? [],
			to: groupedAddresses.to ?? [],
			cc: groupedAddresses.cc ?? [],
			bcc: groupedAddresses.bcc ?? [],
			replyTo: groupedAddresses.reply_to ?? [],
			category: message.category ?? MessageCategory.uncategorized,
			senderTrust,
		};

		const flags = description.messageFlag.map((f) => f.flagName);

		// `accountId` is needed to build per-part `contentUrl` values for the
		// BodyPartResponse list and on the IMAP-backfill path. Resolve it from
		// the bodyStorageKey when the body has already been synced (free — the
		// URI encodes both ids), or fall back to a single Mailbox.get() lookup
		// to avoid a redundant query on the fast path.
		const idsFromKey = message.bodyStorageKey
			? extractAccountIdsFromBodyKey(message.bodyStorageKey)
			: null;
		let accountId = idsFromKey?.accountId;
		let mailbox: MailboxItem | undefined;
		if (!accountId) {
			mailbox = await client.mailbox.get(ownedAccountId, message.mailboxId);
			accountId = mailbox.accountId;
		}

		// Trigger an IMAP backfill when the body has never been stored. The
		// fetcher writes the raw .eml + parsed.json.gz cache + per-part rows
		// as a side-effect. When bodyStorageKey is already set we skip IMAP
		// entirely; the worker has already populated parts.
		let bodyPartRows = description.bodyPart;
		let bodyStorageKey = message.bodyStorageKey;
		if (!bodyStorageKey) {
			// A message whose body-sync exhausted every retry against real
			// (broken) content never gets a bodyStorageKey (issue #1270 / epic
			// #1281 invariant 3) — this branch is the ONLY place that condition
			// can occur, so the sentinel check lives here instead of unconditionally
			// at the top of the handler, which would tax every already-synced
			// read with an S3 HEAD it can never need. Checking before the backfill
			// attempt stops a client from looping through repeated 202s
			// (materializeBodyParts) or repeated synchronous IMAP round-trips
			// (fetchAndGetBody) on a message that can never succeed.
			if (
				await isMessageBodySyncBroken(
					client.storage,
					accountConfigId,
					accountId,
					messageId,
				)
			) {
				throw new UnrecoverableBodyError(UNREADABLE_BODY);
			}

			if (!mailbox) {
				mailbox = await client.mailbox.get(accountId, message.mailboxId);
			}

			// Cheap frugal skip (epic #1281 invariant 6): a mailbox already known
			// paused never even opens a connection. Optimization only —
			// guardConnectionCursor's openBox wrap below is the structural
			// guarantee (issue #1272's read-path detection point).
			if (isCursorRebuildNeeded(mailbox.cursorState)) {
				logger.debug(
					{
						accountId,
						mailboxId: mailbox.mailboxId,
						messageId,
						cursorState: mailbox.cursorState,
					},
					"Mailbox cursor not normal; skipping IMAP body backfill for this request",
				);
			} else {
				const folder = {
					mailboxId: mailbox.mailboxId,
					fullPath: mailbox.fullPath,
					initialSyncCompletedAt: mailbox.initialSyncCompletedAt,
					createdAt: mailbox.createdAt,
					placement: await resolveFolderPlacement(
						client.mailboxSpecialUse,
						accountId,
						mailbox.mailboxId,
					),
				};
				const scope = await client.createConnectionScope(accountId);
				// Guard at the one choke point every UID-based IMAP op already
				// passes through: openBox. A mismatch trips the mailbox to
				// cursor_invalid and throws; caught below as a routine skip (epic
				// #1281 invariant 3) — the request just returns without a fresh
				// backfill this time.
				const connection = guardConnectionCursor(
					await scope.getConnection(),
					{ mailboxService: client.mailbox },
					accountId,
					mailbox,
				);

				await client.bodySync
					.fetchAndGetBody(messageId, accountId, accountConfigId, folder, () =>
						Promise.resolve(connection),
					)
					.catch((error: unknown) => {
						if (error instanceof MailboxCursorPausedError) {
							logger.debug(
								{
									accountId,
									mailboxId: mailbox?.mailboxId,
									messageId,
									cursorState: error.state,
								},
								"Mailbox cursor not normal; skipping IMAP body backfill for this request",
							);
							return;
						}
						throw error;
					})
					.finally(() => scope.disconnect());

				// Body just landed via IMAP — re-read so the response includes the
				// parts the worker just wrote. Without this the first describe of a
				// never-synced message would return an empty bodyParts array.
				const refreshed = await client.message.describe(messageId);
				bodyPartRows = refreshed.bodyPart;
				bodyStorageKey = refreshed.message[0]?.bodyStorageKey;
			}
		}

		// Per-part storage objects are deferred during bulk sync (DEFER_BODY_PARTS)
		// to cut write amplification. Content delivery serves each part straight
		// from storage with no Lambda in the request path, so a deferred (missing)
		// object would surface to the SPA as a hard failure. Materialize them here —
		// idempotent, skips parts already stored — so every contentUrl below
		// resolves on first open. No-op when parts were written eagerly.
		//
		// A missing body object re-arms the SYNC_MESSAGE_BODY cue (so the worker
		// (re)stores it) and leaves the contentUrls to surface a retryable 202 on
		// the content route; any other error is rethrown and 500s loudly.
		const { ready } = await materializeBodyParts(client.bodySync, {
			accountConfigId,
			accountId,
			mailboxId: message.mailboxId,
			messageId,
			uid: message.uid,
			bodyStorageKey,
			cue: client.bodySyncQueue,
			logger,
		});
		const body: DescribeMessageResponse["body"] = await readMessageBody(
			client.storage,
			{ accountConfigId, accountId, messageId, ready },
			bodyPartRows,
		);

		const bodyParts = buildBodyPartResponses(bodyPartRows, {
			contentDeliveryDomain: ctx.config.contentDeliveryDomain,
			accountConfigId,
			accountId,
			messageId,
			sign: getContentSigner(ctx.config),
		});

		const references = description.messageReference.map((ref) => ({
			messageIdValue: ref.messageIdValue,
			referenceType: ref.referenceType,
			referenceOrder: ref.referenceOrder,
		}));

		return {
			message: messageSummary,
			envelope: envelopeResponse,
			flags,
			bodyParts,
			...(body ? { body } : {}),
			references,
		};
	},

	MessageOperations_getRawMessage: async (
		context: Context,
		ctx: HandlerContext<"sync" | "messageManagement">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageId } = context.request.params as { messageId: string };
		return getRawMessageFor(ctx.client, accountConfigId, messageId);
	},

	MessageOperations_getMessageText: async (
		context: Context,
		ctx: HandlerContext<"sync" | "messageManagement" | "body">,
	) => {
		const { messageId } = context.request.params as { messageId: string };
		return getMessageTextFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			messageId,
		);
	},

	MessageOperations_updateMessageFlags: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageId } = context.request.params as { messageId: string };
		const input = context.request.requestBody as UpdateFlagsInput;
		return updateMessageFlagsFor(ctx.client, accountConfigId, messageId, input);
	},
} satisfies Record<
	MessageOperationIds,
	OperationHandler<MessageOperationIds, QueueName>
>;

/**
 * The messages a call moved, each with the folder it came from. One that left
 * the server since then has no row and nothing to undo, so it is not listed.
 */
const movedOutcomes = async (
	{ client, config, identity }: HandlerContext,
	moved: readonly MovedMessage[],
): Promise<Pick<MessageBulkOperationResult, "messages">> => {
	if (moved.length === 0) return {};
	const [linkTo, rows] = await Promise.all([
		messageLinker(client, config.publicOrigin, identity.accountConfigId),
		Promise.all(
			moved.map(({ messageId }) =>
				client.threadMessage.findByMessageId(
					identity.accountConfigId,
					messageId,
				),
			),
		),
	]);
	return {
		messages: moved.flatMap(({ messageId, mailboxId }, index) => {
			const row = rows[index];
			return row ? [{ messageId, mailboxId, link: linkTo(row) }] : [];
		}),
	};
};

export const MessageBulkOperations = {
	MessageBulkOperations_updateFlags: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as BulkUpdateFlagsInput;
		return updateFlagsFor(ctx.client, accountConfigId, input);
	},

	MessageBulkOperations_deleteMessages: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageIds, permanent, expectedMailboxId } = context.request
			.requestBody as {
			messageIds: string[];
			permanent?: boolean;
			expectedMailboxId?: string;
		};

		if (messageIds.length === 0) {
			return { successCount: 0, failureCount: 0 };
		}

		const client = ctx.client;
		const accountId = unwrap(
			await ownedMessages(client, messageIds, accountConfigId, "act"),
		);

		// MessageMoveService handles: Message + ThreadMessage updates + SQS events
		const { refusedMessageIds, trashed } =
			await client.messageMove.deleteMessages(
				accountConfigId,
				messageIds,
				accountId,
				{
					permanent,
					expectedMailboxId,
				},
			);

		// A row whose placement changed under the batch is reported, not dropped.
		// The response already carries per-row counts, which is the honest shape
		// for a batch that partly applied — a 409 over it would deny the deletes
		// that did happen, and silence leaves the client's optimistic removal to
		// reappear with nothing said (imap-mutations R3).
		return {
			successCount: messageIds.length - refusedMessageIds.length,
			failureCount: refusedMessageIds.length,
			...(await movedOutcomes(ctx, trashed)),
		};
	},

	MessageBulkOperations_moveMessages: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageIds, destinationMailboxId, expectedMailboxId } = context
			.request.requestBody as {
			messageIds: string[];
			destinationMailboxId: string;
			expectedMailboxId?: string;
		};

		if (messageIds.length === 0) {
			return { successCount: 0, failureCount: 0 };
		}

		const moved = unwrap(
			await moveMessagesTo(
				ctx.client,
				accountConfigId,
				messageIds,
				{ mailboxId: destinationMailboxId },
				{ expectedMailboxId },
			),
		);
		const successCount = moved.flatMap((group) => group.messageIds).length;

		return {
			successCount,
			failureCount: messageIds.length - successCount,
			...(await movedOutcomes(
				ctx,
				moved.flatMap((group) => group.moved),
			)),
		};
	},

	MessageBulkOperations_copyMessages: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const { messageIds, destinationMailboxId } = context.request
			.requestBody as {
			messageIds: string[];
			destinationMailboxId: string;
		};

		if (messageIds.length === 0) {
			return { successCount: 0, failureCount: 0 };
		}

		const client = ctx.client;
		const accountId = unwrap(
			await ownedMessages(client, messageIds, accountConfigId, "act"),
		);

		// Destination must belong to the same (caller-owned) account, and must be
		// a folder the mail server has settled: the row records the destination
		// before the move confirms, so binding to a folder that may never exist
		// leaves the message pointing at nothing (D12, first row).
		const destination = await client.mailbox.get(
			accountId,
			destinationMailboxId,
		);
		if (destination.accountId !== accountId) {
			throw new ForbiddenError(
				`Destination mailbox ${destinationMailboxId} not in account`,
			);
		}
		unwrap(settledFolder(destination));

		// MessageMoveService handles: Message copies + ThreadMessage creation + SQS events
		await client.messageMove.copyMessages(
			accountConfigId,
			messageIds,
			destinationMailboxId,
			accountId,
		);

		return {
			successCount: messageIds.length,
			failureCount: 0,
		};
	},

	MessageBulkOperations_updateMessageLabels: async (
		context,
		ctx: HandlerContext,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as UpdateMessageLabelsInput;
		return updateMessageLabelsFor(ctx.client, accountConfigId, input);
	},

	MessageBulkOperations_reportSpam: async (
		context,
		ctx: HandlerContext<"sync">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as BulkMessageInput;
		return reportSpamFor(ctx.client, accountConfigId, ctx.identity.sub, input);
	},

	MessageBulkOperations_notSpam: async (
		context,
		ctx: HandlerContext<"sync" | "accountFanout">,
	) => {
		const accountConfigId = ctx.identity.accountConfigId;
		const input = context.request.requestBody as BulkMessageInput;
		return notSpamFor(ctx.client, accountConfigId, ctx.identity.sub, input);
	},
} satisfies Record<
	MessageBulkOperationIds,
	OperationHandler<MessageBulkOperationIds, QueueName>
>;
