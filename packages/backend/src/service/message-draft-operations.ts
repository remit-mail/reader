import type {
	CreateMessageDraftInput,
	OutboxMessageResponse,
} from "@remit/api-openapi-types";
import type { EnvelopeAddressItem, MessageItem } from "@remit/data-ports";
import {
	BadRequestError,
	MessageTextPendingError,
	UnrecoverableBodyError,
} from "@remit/data-ports/errors";
import { renderablePart } from "@remit/data-ports/message-parts";
import {
	buildQuotedBlock,
	type QuotedBlock,
	type QuotedSourceBody,
	textAboveQuote,
	textToHtml,
} from "@remit/data-ports/quoted-message";
import {
	forwardSubject,
	replyAllCopies,
	replyRecipients,
	replySubject,
	replyThread,
} from "@remit/data-ports/reply-envelope";
import { AddressRole, MessageDraftKind } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import {
	isMessageBodySyncBroken,
	materializeBodyParts,
	ownedMessages,
} from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import type { RemitClient } from "./data-client.js";
import { backfillMessageBody } from "./message-action-operations.js";
import { createOutboxMessageFor } from "./outbox-operations.js";
import { unwrap } from "./refusal.js";

type DraftClient = RemitClient<"sync" | "messageManagement" | "body" | "smtp">;
type Description = Awaited<ReturnType<DraftClient["message"]["describe"]>>;

/** No browser says where the person is, so the quote names the zone it uses. */
const QUOTED_DATE = { locale: "en-US", timeZone: "UTC" };

const storedMessage = async (
	client: DraftClient,
	accountConfigId: string,
	accountId: string,
	messageId: string,
): Promise<MessageItem> => {
	const message = await client.message.get(messageId);
	if (message.bodyStorageKey) return message;
	if (
		await isMessageBodySyncBroken(
			client.storage,
			accountConfigId,
			accountId,
			messageId,
		)
	) {
		throw new UnrecoverableBodyError(
			"The text of this message could not be retrieved, so it cannot be quoted.",
		);
	}
	await backfillMessageBody(client, accountConfigId, accountId, message);
	const stored = await client.message.get(messageId);
	if (!stored.bodyStorageKey) throw new MessageTextPendingError(messageId);
	return stored;
};

/** The text of the original, or undefined for a mail that carries none. */
const readSourceBody = async (
	client: DraftClient,
	accountConfigId: string,
	accountId: string,
	message: MessageItem,
	parts: Description["bodyPart"],
): Promise<QuotedSourceBody | undefined> => {
	const part = renderablePart(parts);
	if (!part) return undefined;
	const { messageId, mailboxId, uid, bodyStorageKey } = message;
	const { ready } = await materializeBodyParts(client.bodySync, {
		accountConfigId,
		accountId,
		mailboxId,
		messageId,
		uid,
		bodyStorageKey,
		cue: client.bodySyncQueue,
		logger,
	});
	const stored = ready
		? await client.storage.retrieveBodyPart(
				accountConfigId,
				accountId,
				messageId,
				part.partPath,
			)
		: null;
	if (!stored) throw new MessageTextPendingError(messageId);
	return {
		kind: part.mediaSubtype.toUpperCase() === "HTML" ? "html" : "text",
		content: new TextDecoder().decode(stored),
	};
};

const envelopeOf = (description: Description, message: MessageItem) => {
	const envelope = description.envelope[0];
	const ofRole = (role: string): EnvelopeAddressItem[] =>
		description.envelopeAddress
			.filter((address) => address.addressRole === role)
			.sort((a, b) => a.addressOrder - b.addressOrder);
	return {
		date: envelope?.dateValue ?? message.internalDate,
		subject: envelope?.subject,
		messageIdValue: envelope?.messageIdValue,
		from: ofRole(AddressRole.From),
		replyTo: ofRole(AddressRole.ReplyTo),
		to: ofRole(AddressRole.To),
		cc: ofRole(AddressRole.Cc),
	};
};

const emails = (addresses: readonly EnvelopeAddressItem[]): string[] =>
	addresses.map((address) => address.normalizedEmail);

const notIn = (listed: readonly string[]) => {
	const lowercase = new Set(listed.map((email) => email.toLowerCase()));
	return (email: string): boolean => !lowercase.has(email.toLowerCase());
};

/** Whom the draft goes to: the people answered, and whoever the caller adds. */
const recipientsOf = (
	envelope: ReturnType<typeof envelopeOf>,
	{ kind, toAddresses: added = [] }: CreateMessageDraftInput,
	ownEmail: string,
): { toAddresses: string[]; ccAddresses?: string[] } => {
	if (kind === MessageDraftKind.Forward) return { toAddresses: added };
	const answered = emails(replyRecipients(envelope));
	const toAddresses = [...answered, ...added.filter(notIn(answered))];
	if (kind === MessageDraftKind.Reply) return { toAddresses };
	return {
		toAddresses,
		ccAddresses: emails(replyAllCopies(envelope, ownEmail)).filter(
			notIn(toAddresses),
		),
	};
};

const bodiesOf = (written: string, quoted: QuotedBlock | undefined) => {
	const above = written === "" ? "" : textToHtml(written);
	return {
		textBody: quoted ? textAboveQuote(written, quoted.text) : written,
		htmlBody: `${above}${quoted?.html ?? ""}`,
	};
};

export const createMessageDraftFor = async (
	client: DraftClient,
	config: ApiConfig,
	accountConfigId: string,
	messageId: string,
	input: CreateMessageDraftInput,
): Promise<OutboxMessageResponse> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const message = await storedMessage(
		client,
		accountConfigId,
		accountId,
		messageId,
	);
	const [description, receivedBy] = await Promise.all([
		client.message.describe(messageId),
		client.account.get(accountId),
	]);
	const envelope = envelopeOf(description, message);
	const recipients = recipientsOf(envelope, input, receivedBy.email);
	if (recipients.toAddresses.length === 0) {
		throw new BadRequestError(
			"This draft has nobody to go to. Name at least one address in toAddresses.",
		);
	}

	const isForward = input.kind === MessageDraftKind.Forward;
	const body = await readSourceBody(
		client,
		accountConfigId,
		accountId,
		message,
		description.bodyPart,
	);
	if (isForward && !body) {
		throw new BadRequestError(
			"This message holds attachments only, and a forward leaves attachments behind, so nothing of it would arrive.",
		);
	}
	const quoted =
		body &&
		buildQuotedBlock(
			isForward ? "forward" : "reply",
			envelope,
			body,
			QUOTED_DATE,
		);

	return createOutboxMessageFor(client, config, accountConfigId, {
		accountId: input.accountId ?? accountId,
		...recipients,
		...bodiesOf(input.textBody ?? "", quoted),
		...(isForward
			? { subject: forwardSubject(envelope.subject) }
			: {
					subject: replySubject(envelope.subject),
					...replyThread(envelope.messageIdValue, description.messageReference),
				}),
	});
};
