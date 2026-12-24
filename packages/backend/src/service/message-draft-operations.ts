import type {
	CreateMessageDraftInput,
	OutboxMessageResponse,
} from "@remit/api-openapi-types";
import type { EnvelopeAddressItem } from "@remit/data-ports";
import { BadRequestError } from "@remit/data-ports/errors";
import { costOf, memoryOf } from "@remit/data-ports/memory";
import {
	attachmentParts,
	renderablePart,
} from "@remit/data-ports/message-parts";
import {
	buildQuotedBlock,
	type QuotedBlock,
	textAboveQuote,
	writtenAboveSignature,
} from "@remit/data-ports/quoted-message";
import {
	forwardSubject,
	replyAllCopies,
	replyRecipients,
	replySubject,
	replyThread,
} from "@remit/data-ports/reply-envelope";
import { AddressRole, MessageDraftKind } from "@remit/domain-enums";
import { ownedMessages } from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import { loadSignatureForAccount } from "../handlers/account-signature.js";
import type { RemitClient } from "./data-client.js";
import { responseFilename } from "./message-attachment-operations.js";
import { openMessageText } from "./message-body.js";
import { createOutboxMessageFor } from "./outbox-operations.js";
import { unwrap } from "./refusal.js";

type DraftClient = RemitClient<"sync" | "messageManagement" | "body" | "smtp">;
type Description = Awaited<ReturnType<DraftClient["message"]["describe"]>>;

/** No browser says where the person is, so the quote names the zone it uses. */
const QUOTED_DATE = { locale: "en-US", timeZone: "UTC" };

const envelopeOf = (description: Description) => {
	const envelope = description.envelope[0];
	const ofRole = (role: string): EnvelopeAddressItem[] =>
		description.envelopeAddress
			.filter((address) => address.addressRole === role)
			.sort((a, b) => a.addressOrder - b.addressOrder);
	return {
		date: envelope?.dateValue ?? description.message[0].internalDate,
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
	{
		kind,
		toAddresses: added = [],
		ccAddresses: copies = [],
		bccAddresses: hidden = [],
	}: CreateMessageDraftInput,
	ownEmail: string,
) => {
	const isForward = kind === MessageDraftKind.Forward;
	const answered = isForward ? [] : emails(replyRecipients(envelope));
	const toAddresses = [...answered, ...added.filter(notIn(answered))];
	const others =
		kind === MessageDraftKind.ReplyAll
			? emails(replyAllCopies(envelope, ownEmail)).filter(notIn(toAddresses))
			: [];
	const ccAddresses = [
		...others,
		...copies.filter(notIn([...toAddresses, ...others])),
	];
	return {
		toAddresses,
		ccAddresses,
		bccAddresses: hidden.filter(notIn([...toAddresses, ...ccAddresses])),
	};
};

const bodiesOf = (above: QuotedBlock, quoted: QuotedBlock | undefined) => ({
	textBody: quoted ? textAboveQuote(above.text, quoted.text) : above.text,
	htmlBody: `${above.html}${quoted?.html ?? ""}`,
});

/**
 * What a character of the quote costs in bytes from here on: in the draft, in
 * its stored row, and in an answer that can be JSON inside JSON. Two bytes in
 * every string, because one emoji makes a whole string that wide.
 */
const DRAFT_COST = { any: 7, line: 10, tab: 10, escaped: 12, control: 28 };
/** A character of the original, which stays in memory beside the draft. */
const ORIGINAL_COST = 2;

/** What a forward does not take along, by the name the reader sees. */
const attachmentNames = ({ bodyPart }: Description): string[] =>
	attachmentParts(bodyPart).map(
		(part) =>
			responseFilename(part) ??
			`${part.mediaType}/${part.mediaSubtype}`.toLowerCase(),
	);

export interface MessageDraft {
	draft: OutboxMessageResponse;
	attachmentsLeftBehind: string[];
}

export const createMessageDraftFor = async (
	client: DraftClient,
	config: ApiConfig,
	accountConfigId: string,
	messageId: string,
	input: CreateMessageDraftInput,
): Promise<MessageDraft> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const sendFrom = input.accountId ?? accountId;
	const [{ description, read }, receivedBy, signature] = await Promise.all([
		openMessageText(client, accountConfigId, accountId, messageId),
		client.account.get(accountId),
		loadSignatureForAccount(client.accountSetting, accountConfigId, sendFrom),
	]);
	const envelope = envelopeOf(description);
	const recipients = recipientsOf(envelope, input, receivedBy.email);
	if (recipients.toAddresses.length === 0) {
		throw new BadRequestError(
			"This draft has nobody to go to. Name at least one address in toAddresses.",
		);
	}

	const isForward = input.kind === MessageDraftKind.Forward;
	const part = renderablePart(description.bodyPart);
	if (isForward && !part) {
		throw new BadRequestError(
			"This message holds attachments only, and a forward leaves attachments behind, so nothing of it would arrive.",
		);
	}
	const [text] = part
		? await read([part.partPath], config.textMemoryBytes)
		: [];
	const quoted =
		part &&
		buildQuotedBlock(
			isForward ? "forward" : "reply",
			envelope,
			{
				kind: part.mediaSubtype.toUpperCase() === "HTML" ? "html" : "text",
				content: text,
			},
			QUOTED_DATE,
			config.textMemoryBytes,
		);
	if (quoted) {
		memoryOf(config.textMemoryBytes)(
			text.length * ORIGINAL_COST +
				costOf(quoted.text, DRAFT_COST) +
				costOf(quoted.html, DRAFT_COST),
		);
	}

	const draft = await createOutboxMessageFor(client, config, accountConfigId, {
		accountId: sendFrom,
		...recipients,
		...bodiesOf(
			writtenAboveSignature(input.textBody ?? "", signature.plainText ?? ""),
			quoted,
		),
		...(isForward
			? { subject: forwardSubject(envelope.subject) }
			: {
					subject: replySubject(envelope.subject),
					...replyThread(envelope.messageIdValue, description.messageReference),
				}),
	});
	return {
		draft,
		attachmentsLeftBehind: isForward ? attachmentNames(description) : [],
	};
};
