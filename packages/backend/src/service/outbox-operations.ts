import type {
	CreateOutboxMessageInput,
	MintOutboxAttachmentInput,
	MintOutboxAttachmentResponse,
	OutboxAttachmentRejection,
	OutboxAttachmentResponse,
	OutboxMessageResponse,
	UpdateOutboxMessageInput,
} from "@remit/api-openapi-types";
import type {
	OutboxAttachmentItem,
	OutboxMessageItem,
} from "@remit/data-ports";
import { BadRequestError } from "@remit/data-ports/errors";
import { writtenAboveSignature } from "@remit/data-ports/quoted-message";
import { OutboxAttachmentRejectionReason } from "@remit/domain-enums";
import type {
	InlineOutboxAttachmentReservation,
	OutboxAttachmentRejectionDetail,
	OutboxAttachmentRejectionReasonValue,
} from "@remit/mailbox-service";
import {
	canArriveTwice,
	outboxReasonOf,
	ownedAccount,
} from "@remit/mailbox-service";
import { outboxAttachmentContentId } from "@remit/mailbox-service/outbox-attachment-content";
import { buildStorageContentUrl } from "@remit/storage-service";
import type { ApiConfig } from "../config/api-config.js";
import { getContentSigner } from "../derive/contentSignature.js";
import { outboxLink } from "../derive/messageLink.js";
import { loadSignatureForAccount } from "../handlers/account-signature.js";
import type { RemitClient } from "./data-client.js";
import { unwrap } from "./refusal.js";

export const toOutboxAttachmentResponse =
	(config: ApiConfig) =>
	(item: OutboxAttachmentItem): OutboxAttachmentResponse => ({
		outboxAttachmentId: item.outboxAttachmentId,
		outboxMessageId: item.outboxMessageId,
		filename: item.filename,
		contentType: item.contentType,
		sizeBytes: item.sizeBytes,
		state: item.state,
		contentId: outboxAttachmentContentId(item.outboxAttachmentId),
		contentUrl: buildStorageContentUrl({
			domain: config.contentDeliveryDomain,
			storageKey: item.storageKey,
			sign: getContentSigner(config),
		}),
	});

export const toOutboxMessageResponse = (
	config: ApiConfig,
	item: OutboxMessageItem,
	attachments: OutboxAttachmentItem[] = [],
): OutboxMessageResponse => ({
	attachments: attachments.map(toOutboxAttachmentResponse(config)),
	outboxMessageId: item.outboxMessageId,
	link: outboxLink(config.publicOrigin, item.outboxMessageId),
	accountId: item.accountId,
	fromAddress: item.fromAddress,
	fromName: item.fromName,
	toAddresses: item.toAddresses,
	ccAddresses: item.ccAddresses ?? [],
	bccAddresses: item.bccAddresses ?? [],
	subject: item.subject,
	textBody: item.textBody,
	htmlBody: item.htmlBody,
	missingOriginalId: item.missingOriginalId,
	inReplyTo: item.inReplyTo,
	references: item.references ?? [],
	status: item.status,
	lastError: outboxReasonOf(item),
	mayHaveArrived: canArriveTwice(item),
	sentAt: item.sentAt,
	createdAt: item.createdAt,
	updatedAt: item.updatedAt,
});

const senderOf = async (
	client: RemitClient<never>,
	accountConfigId: string,
	accountId: string,
) => {
	const account = unwrap(
		ownedAccount(await client.account.get(accountId), accountConfigId, "act"),
	);
	return { accountId, fromAddress: account.email };
};

export const createOutboxMessageFor = async (
	client: RemitClient<"smtp">,
	config: ApiConfig,
	accountConfigId: string,
	input: CreateOutboxMessageInput,
): Promise<OutboxMessageResponse> => {
	const message = {
		...(await senderOf(client, accountConfigId, input.accountId)),
		accountConfigId,
		toAddresses: input.toAddresses,
		ccAddresses: input.ccAddresses,
		bccAddresses: input.bccAddresses,
		subject: input.subject,
		textBody: input.textBody,
		htmlBody: input.htmlBody,
		inReplyTo: input.inReplyTo,
		references: input.references,
		missingOriginalId: input.missingOriginalId,
	};
	const { draftKey } = input;
	if (input.sendImmediately) {
		if (draftKey !== undefined) {
			throw new BadRequestError(
				"A mail with a draftKey is made as a draft first, and then sent by its id. Leave out sendImmediately.",
			);
		}
		return toOutboxMessageResponse(
			config,
			await client.outboxQueue.createAndSend(message),
		);
	}
	const draft = await client.outboxQueue.createDraft(message, draftKey);
	return toOutboxMessageResponse(
		config,
		draft,
		draftKey === undefined
			? []
			: await client.outboxAttachment.listFor(
					accountConfigId,
					draft.outboxMessageId,
				),
	);
};

/**
 * The input with the account's signature under what it says, in the formats it
 * came in: a text made of the signature alone would hide an HTML-only message.
 */
export const withAccountSignature = async (
	client: RemitClient<never>,
	accountConfigId: string,
	input: CreateOutboxMessageInput,
): Promise<CreateOutboxMessageInput> => {
	const { plainText = "" } = await loadSignatureForAccount(
		client.accountSetting,
		accountConfigId,
		input.accountId,
	);
	return {
		...input,
		...((input.textBody || !input.htmlBody) && {
			textBody: writtenAboveSignature(input.textBody ?? "", plainText).text,
		}),
		...(input.htmlBody && {
			htmlBody: `${input.htmlBody}${writtenAboveSignature("", plainText).html}`,
		}),
	};
};

export const listOutboxMessagesFor = async (
	client: RemitClient<never>,
	config: ApiConfig,
	accountConfigId: string,
	continuationToken?: string,
	status?: OutboxMessageItem["status"][],
) => {
	const accounts = await client.account.listAllByAccountConfig(accountConfigId);
	if (accounts.length === 0) return { items: [], continuationToken: null };

	const result = await client.outboxMessage.listByAccounts(
		accounts.map((account) => account.accountId),
		{ continuationToken, status },
	);
	return {
		items: result.items.map((item) => toOutboxMessageResponse(config, item)),
		continuationToken: result.continuationToken,
	};
};

export const getOutboxMessageFor = async (
	client: RemitClient<never>,
	config: ApiConfig,
	accountConfigId: string,
	outboxMessageId: string,
): Promise<OutboxMessageResponse> => {
	const outbox = await client.outboxMessage.get(
		accountConfigId,
		outboxMessageId,
	);
	return toOutboxMessageResponse(
		config,
		outbox,
		await client.outboxAttachment.listFor(accountConfigId, outboxMessageId),
	);
};

export const updateOutboxMessageFor = async (
	client: RemitClient<"smtp">,
	config: ApiConfig,
	accountConfigId: string,
	outboxMessageId: string,
	input: UpdateOutboxMessageInput,
	mayHaveArrived?: "Send" | "Refuse",
	readUpdatedAt?: number,
): Promise<OutboxMessageResponse> => {
	const updated = await client.outboxQueue.updateDraft(
		accountConfigId,
		outboxMessageId,
		{
			...(input.accountId !== undefined && {
				sender: await senderOf(client, accountConfigId, input.accountId),
			}),
			attachmentIds: input.attachmentIds,
			toAddresses: input.toAddresses,
			ccAddresses: input.ccAddresses,
			bccAddresses: input.bccAddresses,
			subject: input.subject,
			textBody: input.textBody,
			htmlBody: input.htmlBody,
			inReplyTo: input.inReplyTo,
			references: input.references,
			missingOriginalId: input.missingOriginalId,
			readUpdatedAt,
		},
		mayHaveArrived,
	);
	if (input.attachmentIds !== undefined) {
		await client.outboxAttachment.retainOnly(
			accountConfigId,
			updated.accountId,
			updated.outboxMessageId,
			input.attachmentIds,
		);
	}
	return toOutboxMessageResponse(
		config,
		updated,
		await client.outboxAttachment.listFor(
			accountConfigId,
			updated.outboxMessageId,
		),
	);
};

export const deleteOutboxMessageFor = async (
	client: RemitClient<"smtp">,
	accountConfigId: string,
	outboxMessageId: string,
): Promise<void> => {
	await client.outboxQueue.deleteDraft(accountConfigId, outboxMessageId);
};

export const sendOutboxMessageFor = async (
	client: RemitClient<"smtp">,
	config: ApiConfig,
	accountConfigId: string,
	outboxMessageId: string,
	mayHaveArrived?: "Send" | "Refuse",
	withoutOriginal?: boolean,
): Promise<OutboxMessageResponse> =>
	toOutboxMessageResponse(
		config,
		await client.outboxQueue.send(
			accountConfigId,
			outboxMessageId,
			mayHaveArrived,
			withoutOriginal,
		),
	);

const ATTACHMENT_REJECTED_CODE = "attachment_rejected";
const TOO_LARGE: ReadonlySet<OutboxAttachmentRejectionReasonValue> = new Set([
	OutboxAttachmentRejectionReason.FileTooLarge,
	OutboxAttachmentRejectionReason.MessageTooLarge,
	OutboxAttachmentRejectionReason.TooManyAttachments,
]);

export interface OutboxAttachmentRejectionResponse {
	statusCode: number;
	body: OutboxAttachmentRejection;
}

export const refuseAttachment = (
	detail: OutboxAttachmentRejectionDetail,
): OutboxAttachmentRejectionResponse => ({
	statusCode: TOO_LARGE.has(detail.reason) ? 413 : 400,
	body: {
		code: ATTACHMENT_REJECTED_CODE,
		reason: detail.reason,
		message: detail.message,
		limitBytes: detail.limitBytes,
		usedBytes: detail.usedBytes,
	},
});

export const mintOutboxAttachmentFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	outboxMessageId: string,
	input: MintOutboxAttachmentInput,
	mayHaveArrived?: "Send" | "Refuse",
): Promise<
	MintOutboxAttachmentResponse | OutboxAttachmentRejectionResponse
> => {
	const result = await client.outboxAttachment.mint({
		accountConfigId,
		outboxMessageId,
		mayHaveArrived,
		filename: input.filename,
		contentType: input.contentType,
		sizeBytes: input.sizeBytes,
	});
	return result.outcome === "Rejected"
		? refuseAttachment(result.rejection)
		: result.reservation;
};

export const storeOutboxAttachmentFor = async (
	client: RemitClient<never>,
	accountConfigId: string,
	outboxMessageId: string,
	input: { filename: string; contentType: string; content: Buffer },
	mayHaveArrived?: "Send" | "Refuse",
): Promise<
	InlineOutboxAttachmentReservation | OutboxAttachmentRejectionResponse
> => {
	const result = await client.outboxAttachment.storeInline({
		accountConfigId,
		outboxMessageId,
		mayHaveArrived,
		...input,
	});
	return result.outcome === "Rejected"
		? refuseAttachment(result.rejection)
		: result.reservation;
};

export const completeOutboxAttachmentFor = async (
	client: RemitClient<never>,
	config: ApiConfig,
	accountConfigId: string,
	outboxMessageId: string,
	outboxAttachmentId: string,
	mayHaveArrived?: "Send" | "Refuse",
): Promise<OutboxAttachmentResponse | OutboxAttachmentRejectionResponse> => {
	const result = await client.outboxAttachment.complete({
		accountConfigId,
		outboxMessageId,
		mayHaveArrived,
		outboxAttachmentId,
	});
	return result.outcome === "Rejected"
		? refuseAttachment(result.rejection)
		: toOutboxAttachmentResponse(config)(result.attachment);
};
