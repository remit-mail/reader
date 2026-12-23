import type {
	CreateMessageDraftInput,
	OutboxMessageResponse,
} from "@remit/api-openapi-types";
import type { EnvelopeAddressItem } from "@remit/data-ports";
import { BadRequestError } from "@remit/data-ports/errors";
import { costOf, memoryOf } from "@remit/data-ports/memory";
import {
	isEncapsulatedMessage,
	ownParts,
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
import {
	AddressRole,
	ContentDisposition,
	MessageDraftKind,
} from "@remit/domain-enums";
import { ownedMessages } from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import { loadSignatureForAccount } from "../handlers/account-signature.js";
import type { RemitClient } from "./data-client.js";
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
	ownParts(bodyPart)
		.filter(
			(part) =>
				part.disposition === ContentDisposition.Attachment ||
				isEncapsulatedMessage(part),
		)
		.map(
			(part) =>
				part.dispositionFilename ??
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
	const [{ description, makeOfPart }, receivedBy, signature] =
		await Promise.all([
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
	const quoted =
		part &&
		(await makeOfPart(
			part,
			config.textMemoryBytes,
			(content) => {
				const { text, html } = buildQuotedBlock(
					isForward ? "forward" : "reply",
					envelope,
					{
						kind: part.mediaSubtype.toUpperCase() === "HTML" ? "html" : "text",
						content,
					},
					QUOTED_DATE,
					config.textMemoryBytes,
				);
				memoryOf(config.textMemoryBytes)(
					content.length * ORIGINAL_COST +
						costOf(text, DRAFT_COST) +
						costOf(html, DRAFT_COST),
				);
				return { text, html };
			},
			({ html }) => html,
		));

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
