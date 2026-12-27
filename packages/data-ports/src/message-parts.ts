/**
 * Which body parts belong to which message.
 *
 * A message/rfc822 (or message/global) part is a forwarded message carried
 * whole. Its own parts are stored under its path — `<partPath>.0` is its root —
 * and they belong to the forwarded message: the carrying message neither
 * renders them as its body nor lists them as its attachments.
 */
export interface MessagePart {
	partPath: string;
	mediaType: string;
	mediaSubtype: string;
}

const ENCAPSULATED_MESSAGE_SUBTYPES: ReadonlySet<string> = new Set([
	"rfc822",
	"global",
]);

export const isEncapsulatedMessage = (
	part: Pick<MessagePart, "mediaType" | "mediaSubtype">,
): boolean =>
	part.mediaType.toUpperCase() === "MESSAGE" &&
	ENCAPSULATED_MESSAGE_SUBTYPES.has(part.mediaSubtype.toLowerCase());

/** Whether `part` sits inside the forwarded message at `messagePath`. */
export const isWithinMessage = (
	part: Pick<MessagePart, "partPath">,
	messagePath: string,
): boolean => part.partPath.startsWith(`${messagePath}.`);

/** The forwarded messages a message carries itself, not those nested in them. */
export const outermostMessages = <T extends MessagePart>(
	parts: readonly T[],
): T[] =>
	parts.filter(
		(part) =>
			isEncapsulatedMessage(part) &&
			!parts.some(
				(outer) =>
					isEncapsulatedMessage(outer) && isWithinMessage(part, outer.partPath),
			),
	);

/** The parts that belong to the message itself, not to a message it carries. */
export const ownParts = <T extends MessagePart>(parts: readonly T[]): T[] => {
	const messages = parts.filter(isEncapsulatedMessage);
	return parts.filter(
		(part) =>
			!messages.some((message) => isWithinMessage(part, message.partPath)),
	);
};

/** Every part of the forwarded message at `messagePath`, nested ones included. */
export const encapsulatedParts = <T extends MessagePart>(
	parts: readonly T[],
	messagePath: string,
): T[] => parts.filter((part) => isWithinMessage(part, messagePath));

export type DescribedPart = MessagePart & {
	isMultipart: boolean;
	disposition?: string;
};

const isText =
	(...subtypes: string[]) =>
	(part: DescribedPart): boolean =>
		!part.isMultipart &&
		part.disposition !== "attachment" &&
		part.mediaType === "TEXT" &&
		subtypes.includes(part.mediaSubtype.toUpperCase());

/** The HTML and plain text the message itself has, attachments left out. */
export const textParts = <T extends DescribedPart>(parts: readonly T[]): T[] =>
	ownParts(parts).filter(isText("HTML", "PLAIN"));

const firstText =
	(subtype: "HTML" | "PLAIN") =>
	<T extends DescribedPart>(parts: readonly T[]): T | undefined =>
		ownParts(parts).find(isText(subtype));

/** The first HTML part the message itself has, attachments left out. */
export const htmlPart = firstText("HTML");

/** The first plain text part the message itself has, attachments left out. */
export const plainTextPart = firstText("PLAIN");

/**
 * The part a mail client shows as the text of the message: the first HTML part,
 * else the first plain text part, in the order the parts are listed.
 */
export const renderablePart = <T extends DescribedPart>(
	parts: readonly T[],
): T | undefined => htmlPart(parts) ?? plainTextPart(parts);

/** Whether a part is a file the message brings, or a forwarded message. */
export const isAttachment = (part: DescribedPart): boolean =>
	!part.isMultipart &&
	(part.disposition === "attachment" || isEncapsulatedMessage(part));

/**
 * What the app lists below a message as its attachments, a forwarded message
 * whatever its disposition. Those of a forwarded message are its own.
 */
export const attachmentParts = <T extends DescribedPart>(
	parts: readonly T[],
): T[] => ownParts(parts).filter(isAttachment);

/** What a mail client joins to the text it shows, unless marked as a file. */
const JOINED_TO_TEXT: ReadonlySet<string> = new Set([
	"text/plain",
	"text/html",
	"message/delivery-status",
]);

const isForwardedFile = (
	part: DescribedPart & { dispositionFilename?: string },
): boolean => {
	if (part.isMultipart) return false;
	if (part.disposition === "attachment") return true;
	const type = `${part.mediaType}/${part.mediaSubtype}`.toLowerCase();
	if (JOINED_TO_TEXT.has(type)) return false;
	return !type.startsWith("text/") || part.dispositionFilename !== undefined;
};

/**
 * What a forward takes along as files: every part of the message itself except
 * its text, which the quote has. So pictures in the text count too, and a
 * forwarded message goes whole. Another kind of text counts only with a file
 * name, which keeps the hidden calendar part of an invitation out.
 */
export const forwardedParts = <
	T extends DescribedPart & { dispositionFilename?: string },
>(
	parts: readonly T[],
): T[] => ownParts(parts).filter(isForwardedFile);
