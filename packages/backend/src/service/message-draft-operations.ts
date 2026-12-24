import type {
	CreateMessageDraftInput,
	MessageDraftResponse,
} from "@remit/api-openapi-types";
import type { EnvelopeAddressItem } from "@remit/data-ports";
import { BadRequestError } from "@remit/data-ports/errors";
import { costOf, memoryOf } from "@remit/data-ports/memory";
import {
	forwardedParts,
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
	MessageDraftKind,
	OutboxAttachmentRejectionReason,
} from "@remit/domain-enums";
import {
	type OutboxAttachmentRejectionReasonValue,
	ownedMessages,
} from "@remit/mailbox-service";
import type { ApiConfig } from "../config/api-config.js";
import { loadSignatureForAccount } from "../handlers/account-signature.js";
import { copyPartToDraft } from "./copied-attachment-operations.js";
import type { RemitClient } from "./data-client.js";
import { openMessageText } from "./message-body.js";
import {
	createOutboxMessageFor,
	updateOutboxMessageFor,
} from "./outbox-operations.js";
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

const bodiesOf = (above: QuotedBlock, quoted?: QuotedBlock) => ({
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

/**
 * What is wrong with the file itself, or with the room on the draft. Any other
 * reason says that the copying went wrong, and then the forward is not complete.
 */
const CANNOT_COME_ALONG: ReadonlySet<OutboxAttachmentRejectionReasonValue> =
	new Set([
		OutboxAttachmentRejectionReason.EmptyFile,
		OutboxAttachmentRejectionReason.FileTooLarge,
		OutboxAttachmentRejectionReason.MessageTooLarge,
		OutboxAttachmentRejectionReason.TooManyAttachments,
	]);

/** The start of a picture's address, where HTML or CSS has an address. */
const WRITTEN_PICTURE = /[="'(]\s*data:image\//i;

/**
 * The stored text shows a picture that has a part of its own in the same way,
 * so one without a part is seen only when the mail has no picture part.
 */
const picturesLeftBehind = (
	text: string,
	files: Description["bodyPart"],
): string[] =>
	WRITTEN_PICTURE.test(text) &&
	!files.some(({ mediaType }) => mediaType.toUpperCase() === "IMAGE")
		? [
				"There is a picture in the text that is not a file of its own, so it could not come along.",
			]
		: [];

export const createMessageDraftFor = async (
	client: DraftClient,
	config: ApiConfig,
	accountConfigId: string,
	messageId: string,
	input: CreateMessageDraftInput,
): Promise<MessageDraftResponse> => {
	const accountId = unwrap(
		await ownedMessages(client, [messageId], accountConfigId, "read"),
	);
	const sendFrom = input.accountId ?? accountId;
	const [{ description, read, readFile }, receivedBy, signature] =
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
	const files = isForward ? forwardedParts(description.bodyPart) : [];
	if (isForward && !part && files.length === 0) {
		throw new BadRequestError(
			"This message has no text and no files, so nothing of it would arrive.",
		);
	}
	// A forward without text still needs the message to be stored, for its files.
	const isQuoted = isForward || part !== undefined;
	const text = isQuoted ? await read(part, config.textMemoryBytes) : "";
	const quoted = isQuoted
		? buildQuotedBlock(
				isForward ? "forward" : "reply",
				envelope,
				{
					kind: part?.mediaSubtype.toUpperCase() === "HTML" ? "html" : "text",
					content: text,
				},
				QUOTED_DATE,
				config.textMemoryBytes,
			)
		: undefined;
	if (quoted) {
		memoryOf(config.textMemoryBytes)(
			text.length * ORIGINAL_COST +
				costOf(quoted.text, DRAFT_COST) +
				costOf(quoted.html, DRAFT_COST),
		);
	}

	const above = writtenAboveSignature(
		input.textBody ?? "",
		signature.plainText ?? "",
	);
	if (!isForward) {
		return createOutboxMessageFor(client, config, accountConfigId, {
			accountId: sendFrom,
			...recipients,
			...bodiesOf(above, quoted),
			subject: replySubject(envelope.subject),
			...replyThread(envelope.messageIdValue, description.messageReference),
		});
	}

	// The quote goes in last. Until then nobody can send the draft, so a forward
	// that stops halfway never goes out without a file.
	const { outboxMessageId } = await createOutboxMessageFor(
		client,
		config,
		accountConfigId,
		{
			accountId: sendFrom,
			...recipients,
			...bodiesOf(above),
			subject: forwardSubject(envelope.subject),
			missingOriginalId: messageId,
		},
	);
	const attachmentsLeftBehind = picturesLeftBehind(text, files);
	// One at a time, so only one file is in memory.
	for (const file of files) {
		const copied = await copyPartToDraft(
			client,
			{ accountConfigId, outboxMessageId },
			file,
			readFile,
		);
		if (copied.outcome === "Completed") continue;
		const { reason, message } = copied.rejection;
		if (!CANNOT_COME_ALONG.has(reason)) {
			throw new Error(
				`Part ${file.partPath} of message ${messageId} was not copied to draft ${outboxMessageId}: ${reason}`,
			);
		}
		attachmentsLeftBehind.push(message);
	}
	const draft = await updateOutboxMessageFor(
		client,
		config,
		accountConfigId,
		outboxMessageId,
		{ ...bodiesOf(above, quoted), missingOriginalId: null },
	);
	return { ...draft, attachmentsLeftBehind };
};
