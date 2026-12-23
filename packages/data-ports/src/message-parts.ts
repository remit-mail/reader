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

/** The order the parts have in the mail, which no store keeps by itself. */
export const byPartPath = (
	a: Pick<MessagePart, "partPath">,
	b: Pick<MessagePart, "partPath">,
): number => a.partPath.localeCompare(b.partPath, "en", { numeric: true });

export interface DisposedPart extends MessagePart {
	isMultipart: boolean;
	disposition?: string;
	dispositionFilename?: string;
}

/** Whether the part is plain text or HTML, as the text of a message is. */
export const isMailText = (part: DisposedPart): boolean =>
	!part.isMultipart &&
	part.mediaType === "TEXT" &&
	["PLAIN", "HTML"].includes(part.mediaSubtype.toUpperCase());

const isAlternative = (
	parts: readonly DisposedPart[],
	{ partPath }: DisposedPart,
): boolean => {
	const parentPath = partPath.includes(".")
		? partPath.slice(0, partPath.lastIndexOf("."))
		: "0";
	return parts.some(
		(part) =>
			part.partPath === parentPath &&
			part.mediaSubtype.toUpperCase() === "ALTERNATIVE",
	);
};

/**
 * The text and HTML files a message carries without calling them attachments,
 * for parts in mail order. A named text is such a file when the message has
 * another text to show: one without a name, or an alternative, whose name says
 * nothing. A name before that text counts only with an explicit `inline`,
 * because some senders name the text itself and a mailing list adds its footer
 * after it.
 */
export const inlineTextFiles = <T extends DisposedPart>(
	parts: readonly T[],
): T[] => {
	const texts = ownParts(parts).filter(
		(part) => isMailText(part) && part.disposition !== "attachment",
	);
	const isNamed = (part: T): boolean =>
		part.dispositionFilename !== undefined && !isAlternative(parts, part);
	const shown = Math.max(
		0,
		texts.findIndex((part) => !isNamed(part)),
	);
	return texts.filter(
		(part, index) =>
			isNamed(part) &&
			(index > shown || (index < shown && part.disposition === "inline")),
	);
};

/** The parts with every `inlineTextFiles` file listed as the attachment it is. */
export const withTextFilesAttached = <T extends DisposedPart>(
	parts: readonly T[],
): T[] => {
	const files = new Set(inlineTextFiles(parts));
	return parts.map((part) =>
		files.has(part) ? { ...part, disposition: "attachment" } : part,
	);
};

/**
 * The part a mail client shows as the text of the message: the first HTML part,
 * else the first plain text part, for parts in mail order.
 */
export const renderablePart = <T extends DisposedPart>(
	parts: readonly T[],
): T | undefined => {
	const texts = ownParts(withTextFilesAttached(parts)).filter(
		(part) => isMailText(part) && part.disposition !== "attachment",
	);
	const ofSubtype = (subtype: string): T | undefined =>
		texts.find((part) => part.mediaSubtype.toUpperCase() === subtype);
	return ofSubtype("HTML") ?? ofSubtype("PLAIN");
};
