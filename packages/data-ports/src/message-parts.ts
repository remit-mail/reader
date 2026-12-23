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
	sizeOctets?: number;
	contentId?: string;
	/** Of a multipart/related: the Content-ID its `start` parameter names. */
	startContentId?: string;
}

/** Whether the part is plain text or HTML, as the text of a message is. */
export const isMailText = (part: DisposedPart): boolean =>
	!part.isMultipart &&
	part.mediaType === "TEXT" &&
	["PLAIN", "HTML"].includes(part.mediaSubtype.toUpperCase());

const parentPathOf = ({ partPath }: DisposedPart): string | undefined => {
	if (partPath === "0") return undefined;
	const end = partPath.lastIndexOf(".");
	return end === -1 ? "0" : partPath.slice(0, end);
};

const isShownText = (part: DisposedPart): boolean =>
	isMailText(part) && part.disposition !== "attachment";

/**
 * Whether the part is what its place in the mail makes it show: an alternative
 * of the text, or the root of a multipart/related, which is the page that its
 * other parts are used in (RFC 2387).
 */
const isPresentation = (
	parts: readonly DisposedPart[],
	part: DisposedPart,
): boolean => {
	const parentPath = parentPathOf(part);
	const parent = parts.find(
		({ isMultipart, partPath }) => isMultipart && partPath === parentPath,
	);
	switch (parent?.mediaSubtype.toUpperCase()) {
		case "ALTERNATIVE":
			return true;
		case "RELATED": {
			const children = parts.filter(
				(other) => parentPathOf(other) === parentPath,
			);
			const start = children.find(
				({ contentId }) =>
					contentId !== undefined && contentId === parent?.startContentId,
			);
			return (start ?? children[0]) === part;
		}
		default:
			return false;
	}
};

/**
 * The text and HTML files a message carries without calling them attachments,
 * for parts in mail order. A named text is such a file when the message has
 * another text to show: one without a name, or one shown for its place, whose name
 * says nothing. A name before that text counts only with an explicit `inline`,
 * because some senders name the text itself and a mailing list adds its footer
 * after it.
 */
export const inlineTextFiles = <T extends DisposedPart>(
	parts: readonly T[],
): T[] => {
	const texts = ownParts(parts).filter(isShownText);
	const isNamed = (part: T): boolean =>
		part.dispositionFilename !== undefined && !isPresentation(parts, part);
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
 * else the first plain text part, for parts in mail order. An empty part counts
 * only when every text is empty.
 */
export const renderablePart = <T extends DisposedPart>(
	parts: readonly T[],
): T | undefined => {
	const texts = ownParts(withTextFilesAttached(parts)).filter(isShownText);
	const filled = texts.filter((part) => part.sizeOctets !== 0);
	const candidates = filled.length > 0 ? filled : texts;
	const ofSubtype = (subtype: string): T | undefined =>
		candidates.find((part) => part.mediaSubtype.toUpperCase() === subtype);
	return ofSubtype("HTML") ?? ofSubtype("PLAIN");
};
