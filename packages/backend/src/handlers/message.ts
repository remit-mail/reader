import type {
	BodyPartResponse,
	BulkMessageInput,
	BulkUpdateFlagsInput,
	CreateMessageDraftInput,
	EnvelopeAddressResponse,
	EnvelopeResponse,
	MessageBulkOperationResult,
	UpdateFlagsInput,
	UpdateMessageLabelsInput,
} from "@remit/api-openapi-types";
import { BadRequestError, ForbiddenError } from "@remit/data-ports/errors";
import { attachmentParts } from "@remit/data-ports/message-parts";
import {
	ContentDisposition,
	MediaType,
	MessageCategory,
	SenderTrust,
} from "@remit/domain-enums";
import {
	type MovedMessage,
	moveMessagesTo,
	ownedMessages,
	ownedMessagesByAccount,
	settledFolder,
	withinOneAccount,
} from "@remit/mailbox-service";
import {
	type ContentSigner,
	isStorageNotFoundError as isStorageNotFoundErrorFromService,
} from "@remit/storage-service";
import type { Context } from "openapi-backend";
import type { ApiConfig } from "../config/api-config.js";
import { deriveAutoMoved } from "../derive/autoMoved.js";
import { getContentSigner } from "../derive/contentSignature.js";
import { buildContentUrl } from "../derive/contentUrl.js";
import { linkOfMessage, linkOfMoved } from "../derive/messageLink.js";
import { deriveSenderTrust } from "../derive/senderTrust.js";
import {
	getRawMessageFor,
	notSpamFor,
	reportSpamFor,
	updateFlagsFor,
	updateMessageFlagsFor,
	updateMessageLabelsFor,
} from "../service/message-action-operations.js";
import { responseFilename } from "../service/message-attachment-operations.js";
import { describedText, withFetchedBody } from "../service/message-body.js";
import { createMessageDraftFor } from "../service/message-draft-operations.js";
import { getMessageTextFor } from "../service/message-text-operations.js";
import type { QueueName } from "../service/queues.js";
import { unwrap } from "../service/refusal.js";
import type {
	HandlerContext,
	MessageBulkOperationIds,
	MessageOperationIds,
	OperationHandler,
} from "../types.js";
import { toBoolean } from "./query-boolean.js";

export {
	GENERIC_FAILURE_REASON,
	settleSpamReportBulk,
} from "../service/message-action-operations.js";

export const isStorageNotFoundError = (error: unknown): boolean =>
	isStorageNotFoundErrorFromService(error);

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
	const attachments = new Set(attachmentParts(parts));
	return parts.map((part) => ({
		bodyPartId: part.bodyPartId,
		partPath: part.partPath,
		mediaType: assertMediaType(part.mediaType, part.bodyPartId),
		mediaSubtype: part.mediaSubtype,
		sizeOctets: part.sizeOctets,
		disposition: assertDisposition(part.disposition, part.bodyPartId),
		dispositionFilename: responseFilename(part),
		isMultipart: part.isMultipart,
		isAttachment: attachments.has(part),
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
		const accountId = unwrap(
			await ownedMessages(client, [messageId], accountConfigId, "read"),
		);
		const description = await client.message.describe(messageId);

		const message = description.message[0];
		const envelope = description.envelope[0];
		const threadMessage = await client.threadMessage.findByMessageId(
			accountConfigId,
			messageId,
		);

		const autoMoved = deriveAutoMoved(message);

		// Labels applied to this message (issue #26) — filter-, organize-, and
		// manually-applied alike. A message rarely carries more than a handful, so
		// a `get` per label id (not a batch fetch) is the whole cost.
		const [labels, link] = await Promise.all([
			client.messageLabel.listByMessageId(message.messageId).then((rows) =>
				Promise.all(
					rows.map(async (row) => {
						const label = await client.label.get(accountConfigId, row.labelId);
						return {
							labelId: label.labelId,
							name: label.name,
							color: label.color,
						};
					}),
				),
			),
			linkOfMessage(client, ctx.config.publicOrigin, accountId, threadMessage),
		]);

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
			...link,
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

		// The body may land only now. The rest of the answer stays as it was read
		// above, so only the text and the parts come from here.
		const isBodyLeftOut = toBoolean(context.request.query?.body) === false;
		const withBody = isBodyLeftOut
			? description
			: await withFetchedBody(client, accountConfigId, accountId, description);
		// Content delivery serves each part straight from storage, with no code in
		// the request path. This read also stores the parts that sync deferred, so
		// every contentUrl below resolves on first open.
		const body = isBodyLeftOut
			? undefined
			: await describedText(client, accountConfigId, accountId, withBody);

		const bodyParts = buildBodyPartResponses(withBody.bodyPart, {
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

	MessageOperations_createMessageDraft: async (
		context: Context,
		ctx: HandlerContext<"sync" | "messageManagement" | "body" | "smtp">,
	) => {
		const { messageId } = context.request.params as { messageId: string };
		const { draft } = await createMessageDraftFor(
			ctx.client,
			ctx.config,
			ctx.identity.accountConfigId,
			messageId,
			context.request.requestBody as CreateMessageDraftInput,
		);
		return draft;
	},
} satisfies Record<
	MessageOperationIds,
	OperationHandler<MessageOperationIds, QueueName>
>;

/**
 * The messages a call moved, each with the folder it came from, and those that
 * leave later. Reads nothing: the moves are on their way by now, and a failure
 * here would hide them.
 */
const movedOutcomes = (
	{ publicOrigin }: ApiConfig,
	moved: readonly MovedMessage[],
	delayedMessageIds: string[],
): Pick<MessageBulkOperationResult, "messages" | "delayedMessageIds"> => ({
	...(moved.length > 0
		? {
				messages: moved.map((message) => ({
					messageId: message.messageId,
					mailboxId: message.mailboxId,
					...linkOfMoved(publicOrigin, message),
				})),
			}
		: {}),
	...(delayedMessageIds.length > 0 ? { delayedMessageIds } : {}),
});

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
		const { confirmation } = context.request.query as {
			confirmation?: number;
		};

		if (messageIds.length === 0) {
			return { successCount: 0, failureCount: 0 };
		}
		const count = new Set(messageIds).size;
		if (permanent && confirmation !== undefined && confirmation !== count) {
			throw new BadRequestError(
				`The confirmation is ${confirmation}, but the number of messages in the request is ${count}, so nothing was erased.`,
			);
		}

		const client = ctx.client;
		const byAccount = unwrap(
			await ownedMessagesByAccount(client, messageIds, accountConfigId, "act"),
		);
		const [found] = unwrap(withinOneAccount(byAccount));
		if (!found) return { successCount: 0, failureCount: messageIds.length };
		const [accountId, presentIds] = found;

		// MessageMoveService handles: Message + ThreadMessage updates + SQS events
		const { refusedMessageIds, trashed, delayedMessageIds } =
			await client.messageMove.deleteMessages(
				accountConfigId,
				presentIds,
				accountId,
				{
					permanent,
					expectedMailboxId,
					onlyInTrash: confirmation !== undefined,
				},
			);

		// A row whose placement changed under the batch is reported, not dropped, and
		// so is a message that is gone. The response already carries per-row counts, which is the honest shape
		// for a batch that partly applied — a 409 over it would deny the deletes
		// that did happen, and silence leaves the client's optimistic removal to
		// reappear with nothing said (imap-mutations R3).
		const deleted = new Set(
			presentIds.filter((id) => !refusedMessageIds.includes(id)),
		);
		const successCount = messageIds.filter((id) => deleted.has(id)).length;
		return {
			successCount,
			failureCount: messageIds.length - successCount,
			...movedOutcomes(ctx.config, trashed, delayedMessageIds),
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

		const groups = unwrap(
			await moveMessagesTo(
				ctx.client,
				accountConfigId,
				messageIds,
				{ mailboxId: destinationMailboxId },
				{ expectedMailboxId },
			),
		);
		const moved = groups.flatMap((group) => group.moved);
		const movedIds = new Set(moved.map(({ messageId }) => messageId));
		const successCount = messageIds.filter((id) => movedIds.has(id)).length;

		return {
			successCount,
			failureCount: messageIds.length - successCount,
			...movedOutcomes(
				ctx.config,
				moved,
				groups.flatMap((group) => group.delayedMessageIds),
			),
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
