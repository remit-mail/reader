import { Readable } from "node:stream";
import type {
	OutboxMessageItem,
	OutboxSchedulingPartItem,
} from "@remit/data-ports";
import { wireMessageId } from "@remit/data-ports/id";
import nodemailer, { type SendMailOptions } from "nodemailer";

export interface MailMessage {
	from: string;
	to: string[];
	cc?: string[] | undefined;
	bcc?: string[] | undefined;
	replyTo?: string | undefined;
	subject?: string | undefined;
	text?: string | undefined;
	html?: string | undefined;
	messageId: string;
	inReplyTo?: string | undefined;
	references?: string | undefined;
	date?: Date | undefined;
	attachments?: MailAttachment[] | undefined;
	/** A calendar scheduling message's `text/calendar; method=…` part (RFC 6047). */
	icalEvent?: { method: string; content: string } | undefined;
}

export interface MailAttachment {
	filename: string;
	content: Buffer;
	contentType: string;
	cid?: string;
	contentDisposition?: "attachment" | "inline";
}

// Nodemailer parses the From string back into a name and an address, so a
// display name carrying a quote or a backslash has to survive that round trip.
const formatFrom = (address: string, name: string | undefined): string =>
	name ? `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>` : address;

const placeAttachment = (
	attachment: MailAttachment,
	html: string | undefined,
): MailAttachment => {
	if (!attachment.cid || attachment.contentDisposition) return attachment;
	if (html?.includes(`cid:${attachment.cid}`)) {
		return { ...attachment, contentDisposition: "inline" };
	}
	const { cid: _unreferenced, ...standalone } = attachment;
	return standalone;
};

/** The one description of an outgoing message: the wire copy and the Sent copy. */
export const buildMailMessage = (
	outbox: OutboxMessageItem,
	attachments?: MailAttachment[],
	schedulingPart?: Pick<OutboxSchedulingPartItem, "method" | "icalData"> | null,
): MailMessage => ({
	from: formatFrom(outbox.fromAddress, outbox.fromName),
	to: outbox.toAddresses,
	cc: outbox.ccAddresses,
	bcc: outbox.bccAddresses,
	replyTo: outbox.replyToAddress,
	subject: outbox.subject,
	text: outbox.textBody,
	html: outbox.htmlBody,
	messageId: wireMessageId(outbox.messageIdValue),
	inReplyTo: outbox.inReplyTo ? wireMessageId(outbox.inReplyTo) : undefined,
	references: outbox.references?.map(wireMessageId).join(" "),
	// Only the Sent copy has one to carry: the row is stamped after the
	// submission is accepted, so on the wire path this is always absent and
	// nodemailer dates the message as it goes out.
	date: outbox.sentAt ? new Date(outbox.sentAt) : undefined,
	attachments: attachments?.map((attachment) =>
		placeAttachment(attachment, outbox.htmlBody),
	),
	icalEvent: schedulingPart
		? {
				method: schedulingPart.method.toUpperCase(),
				content: schedulingPart.icalData,
			}
		: undefined,
});

// 57 bytes make one full base64 line.
export const SLICE_BYTES = 57 * 1024;

const slicesOf = function* (content: Buffer): Generator<Buffer> {
	for (let at = 0; at < content.byteLength; at += SLICE_BYTES) {
		yield content.subarray(at, at + SLICE_BYTES);
	}
};

/**
 * Nodemailer encodes a Buffer in one go, which holds a large file several times
 * over, so a file goes to it in slices. A mail as a file stays whole: nodemailer
 * reads all of it to choose the encoding it declares.
 */
const encodableContent = ({
	content,
	contentType,
}: MailAttachment): Buffer | Readable =>
	/^message\//i.test(contentType) ? content : Readable.from(slicesOf(content));

/** Good for one message: nodemailer reads the files as it builds it. */
export const toNodemailerOptions = (message: MailMessage): SendMailOptions => ({
	from: message.from,
	to: message.to,
	cc: message.cc,
	bcc: message.bcc,
	replyTo: message.replyTo,
	subject: message.subject,
	text: message.text,
	html: message.html,
	messageId: message.messageId,
	inReplyTo: message.inReplyTo,
	references: message.references,
	date: message.date,
	attachments: message.attachments?.map((a) => ({
		filename: a.filename,
		content: encodableContent(a),
		contentType: a.contentType,
		cid: a.cid,
		contentDisposition: a.contentDisposition,
	})),
	icalEvent: message.icalEvent,
});

/** The same message as RFC822 bytes, for an IMAP APPEND. */
export const renderRawMessage = async (
	message: MailMessage,
): Promise<Buffer> => {
	const transport = nodemailer.createTransport({ streamTransport: true });
	const render = async (): Promise<AsyncIterable<Buffer>> => {
		const info = await transport.sendMail(toNodemailerOptions(message));
		return info.message as AsyncIterable<Buffer>;
	};

	// Measured first and then written in place: joining the pieces of a finished
	// message holds all of it twice.
	let length = 0;
	for await (const chunk of await render()) length += chunk.byteLength;

	const raw = Buffer.alloc(length);
	let at = 0;
	for await (const chunk of await render()) {
		raw.set(chunk, at);
		at += chunk.byteLength;
	}
	return raw;
};
