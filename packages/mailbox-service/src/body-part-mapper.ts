/**
 * Pair every persisted `BodyPart` row with the decoded bytes mailparser
 * produced for the same MIME node. Total function: returns one
 * `BodyPartContentPair` per non-multipart leaf, never undefined, never
 * throws on well-formed input.
 *
 * Source of truth (per issue #395):
 *   - `partPath`, `contentType`, `contentId`, `dispositionFilename`,
 *     `sizeOctets` — owned by BODYSTRUCTURE (the `BodyPart` row).
 *   - Decoded bytes — owned by mailparser (`parsed.text`, `parsed.html`,
 *     `parsed.attachments[i].content`).
 *   - `parsed.attachments[i].partId` is also dot-numbered (set at runtime
 *     in `mail-parser.js:860`; missing from `@types/mailparser`; surfaced
 *     here via `./types/mailparser-augment.d.ts`). Structural pairing on
 *     `partId === partPath` is the dominant strategy for non-text leaves.
 *
 * Per leaf in declaration order:
 *   1. An attachment whose `partId` is the leaf's `partPath` is the leaf's own
 *      content, whatever its type or size. No other leaf can take it.
 *   2. text/plain and text/html that are no attachment are the text of the
 *      message. mailparser joins them, so the first of each kind gets
 *      `parsed.text` or `parsed.html`, and later ones get empty. A client
 *      shows the first too (`renderablePart`), so size plays no role here.
 *   3. A leaf with `sizeOctets === 0` takes nothing that is not its own.
 *   4. Any other leaf tries the attachments no leaf owns, in order:
 *      a. contentId match (case + angle-insensitive)
 *      b. dispositionFilename match (case-insensitive)
 *      c. content-type compatibility class: exact → binary-family
 *         (any non-text/*) → text-family
 *      d. positional fallback: next unconsumed attachment in declaration
 *         order. Logs at `debug` so operators can see "we guessed"
 *         pairings without spamming higher levels.
 *   5. Anything still unpaired → zero-byte Buffer + structured `warn` log. A
 *      message/delivery-status is one: mailparser joins it to the text.
 *
 * The mapper assumes well-formed input — malformed MIME is rejected
 * upstream in `mime-walker.ts`. If a leaf truly has no source bytes
 * available (e.g. mailparser tolerated a malformed message that
 * BODYSTRUCTURE disagrees with on leaf count), it gets the empty-Buffer
 * fallback rather than a throw, so the call site stays simple.
 */

/// <reference path="./types/mailparser-augment.d.ts" />

import { Buffer } from "node:buffer";
import { inspect } from "node:util";
import type { BodyPartItem } from "@remit/data-ports";
import { ROOT_PART_PATH } from "@remit/data-ports/id";
import {
	encapsulatedParts,
	isEncapsulatedMessage,
	outermostMessages,
	ownParts,
} from "@remit/data-ports/message-parts";
import {
	MATERIALIZED_SENTINEL_PART_PATH,
	MATERIALIZED_SENTINEL_V4_PART_PATH,
} from "@remit/storage-service";
import type { Attachment, ParsedMail } from "mailparser";
import { parseMail } from "./body-parse.js";

export interface BodyPartContentPair {
	partPath: string;
	contentType: string;
	content: Buffer;
}

export type MapperInput = Pick<
	BodyPartItem,
	| "partPath"
	| "isMultipart"
	| "mediaType"
	| "mediaSubtype"
	| "contentId"
	| "dispositionFilename"
	| "disposition"
> & {
	/**
	 * Bytes the BODYSTRUCTURE leaf declares. Optional so hand-built test
	 * inputs don't have to fabricate it — in production every BodyPart row
	 * carries this field. 0 also stands for a size the server left out.
	 */
	sizeOctets?: number;
};

export interface MapperLogger {
	warn(obj: Record<string, unknown>, msg: string): void;
	debug?(obj: Record<string, unknown>, msg: string): void;
}

export interface MapperContext {
	messageId?: string;
	logger?: MapperLogger;
}

const EMPTY_BUFFER = Buffer.alloc(0);

const stripAngles = (value: string): string => value.replace(/^<+|>+$/g, "");

const buildContentType = (
	part: Pick<BodyPartItem, "mediaType" | "mediaSubtype">,
): string => `${part.mediaType.toLowerCase()}/${part.mediaSubtype}`;

const textToBuffer = (value: string | false | undefined): Buffer => {
	if (typeof value !== "string" || value.length === 0) return EMPTY_BUFFER;
	return Buffer.from(value, "utf8");
};

const isTextStar = (contentType: string): boolean =>
	contentType.toLowerCase().startsWith("text/");

/** Match by contentId (case + angle-insensitive). */
const findByContentId = (
	attachments: readonly Attachment[],
	consumed: ReadonlySet<number>,
	contentId: string,
): number | null => {
	const target = stripAngles(contentId).toLowerCase();
	for (let i = 0; i < attachments.length; i++) {
		if (consumed.has(i)) continue;
		const att = attachments[i];
		const candidates = [att.cid, att.contentId];
		for (const cand of candidates) {
			if (typeof cand !== "string") continue;
			if (stripAngles(cand).toLowerCase() === target) return i;
		}
	}
	return null;
};

/** Match by dispositionFilename (case-insensitive). */
const findByFilename = (
	attachments: readonly Attachment[],
	consumed: ReadonlySet<number>,
	filename: string,
): number | null => {
	const target = filename.toLowerCase();
	for (let i = 0; i < attachments.length; i++) {
		if (consumed.has(i)) continue;
		const att = attachments[i];
		if (typeof att.filename !== "string") continue;
		if (att.filename.toLowerCase() === target) return i;
	}
	return null;
};

/**
 * Content-type compatibility class. The BodyPart row's content-type is the
 * sender's verbatim label; mailparser's `att.contentType` is sniffed from
 * filename extension. They often disagree (the Odido bug — postmortem
 * #394 — is `application/octet-stream` vs `application/pdf`).
 *
 * Order:
 *   1. Exact match (`application/pdf` ↔ `application/pdf`).
 *   2. Binary family — leaf is non-`text/*`, attachment is non-`text/*`.
 *      Covers octet-stream ↔ pdf, octet-stream ↔ image, etc.
 *   3. Text family — leaf is `text/*`, attachment is `text/*`.
 */
const findByContentTypeClass = (
	attachments: readonly Attachment[],
	consumed: ReadonlySet<number>,
	contentType: string,
): number | null => {
	const target = contentType.toLowerCase();
	const leafIsText = isTextStar(target);

	for (let i = 0; i < attachments.length; i++) {
		if (consumed.has(i)) continue;
		const att = attachments[i];
		if (att.contentType?.toLowerCase() === target) return i;
	}

	if (!leafIsText) {
		for (let i = 0; i < attachments.length; i++) {
			if (consumed.has(i)) continue;
			const att = attachments[i];
			const attType = att.contentType?.toLowerCase();
			if (!attType) continue;
			if (!isTextStar(attType)) return i;
		}
	} else {
		for (let i = 0; i < attachments.length; i++) {
			if (consumed.has(i)) continue;
			const att = attachments[i];
			const attType = att.contentType?.toLowerCase();
			if (!attType) continue;
			if (isTextStar(attType)) return i;
		}
	}

	return null;
};

/** Positional fallback: next unconsumed attachment in declaration order. */
const findPositional = (
	attachments: readonly Attachment[],
	consumed: ReadonlySet<number>,
): number | null => {
	for (let i = 0; i < attachments.length; i++) {
		if (!consumed.has(i)) return i;
	}
	return null;
};

const pairUnownedLeaf = (
	part: MapperInput,
	attachments: readonly Attachment[],
	consumed: Set<number>,
	context: MapperContext,
): { content: Buffer; paired: true } | { paired: false } => {
	const contentType = buildContentType(part);

	if (part.contentId) {
		const byCid = findByContentId(attachments, consumed, part.contentId);
		if (byCid !== null) {
			consumed.add(byCid);
			return { content: attachments[byCid].content, paired: true };
		}
	}

	if (part.dispositionFilename) {
		const byName = findByFilename(
			attachments,
			consumed,
			part.dispositionFilename,
		);
		if (byName !== null) {
			consumed.add(byName);
			return { content: attachments[byName].content, paired: true };
		}
	}

	const byType = findByContentTypeClass(attachments, consumed, contentType);
	if (byType !== null) {
		consumed.add(byType);
		return { content: attachments[byType].content, paired: true };
	}

	const positional = findPositional(attachments, consumed);
	if (positional !== null) {
		consumed.add(positional);
		const chosen = attachments[positional];
		// Audit log so operators can see "we guessed" pairings when a
		// well-formed message takes the structural-fallback path. Helps
		// triage cases where mailparser and BODYSTRUCTURE disagree more
		// than the earlier matchers can handle.
		context.logger?.debug?.(
			{
				messageId: context.messageId,
				partPath: part.partPath,
				leafContentType: contentType,
				chosenAttachmentPartId: chosen.partId ?? null,
				chosenAttachmentContentType: chosen.contentType ?? null,
				chosenAttachmentFilename: chosen.filename ?? null,
			},
			"body-part-mapper: positional fallback paired leaf with next residual attachment",
		);
		return { content: chosen.content, paired: true };
	}

	return { paired: false };
};

const pathOf = ({ partId }: Attachment): string => partId ?? ROOT_PART_PATH;

/**
 * Pair body-part rows with mailparser bytes. Returns one pair per
 * non-multipart leaf, in the order the leaves appear in `bodyParts`.
 *
 * Never throws on well-formed input. Leaves with no source bytes get an
 * empty Buffer; the call site does not need a try/catch.
 */
export const mapBodyPartsToContent = (
	bodyParts: readonly MapperInput[],
	parsed: Pick<ParsedMail, "text" | "html" | "attachments">,
	context: MapperContext = {},
): BodyPartContentPair[] => {
	const pairs: BodyPartContentPair[] = [];
	const leaves = bodyParts.filter((part) => !part.isMultipart);
	const leafPaths = new Set(leaves.map((part) => part.partPath));
	const attachments = parsed.attachments ?? [];
	const owned = new Map(attachments.map((att) => [pathOf(att), att]));
	const unowned = attachments.filter((att) => !leafPaths.has(pathOf(att)));
	const consumed = new Set<number>();
	const messageText: Record<string, Buffer> = {
		"text/plain": textToBuffer(parsed.text),
		"text/html": textToBuffer(parsed.html),
	};

	for (const part of leaves) {
		const { partPath } = part;
		const contentType = buildContentType(part);

		const own = owned.get(partPath);
		if (own) {
			pairs.push({ partPath, contentType, content: own.content });
			continue;
		}

		if (contentType in messageText && part.disposition !== "attachment") {
			pairs.push({ partPath, contentType, content: messageText[contentType] });
			messageText[contentType] = EMPTY_BUFFER;
			continue;
		}

		if (part.sizeOctets === 0) {
			pairs.push({ partPath, contentType, content: EMPTY_BUFFER });
			continue;
		}

		const result = pairUnownedLeaf(part, unowned, consumed, context);
		if (result.paired) {
			pairs.push({ partPath, contentType, content: result.content });
			continue;
		}

		context.logger?.warn(
			{
				messageId: context.messageId,
				partPath: part.partPath,
				contentType,
				contentId: part.contentId,
				filename: part.dispositionFilename,
			},
			"body-part-mapper: no source bytes for leaf; pairing with zero-byte buffer",
		);
		pairs.push({ partPath, contentType, content: EMPTY_BUFFER });
	}

	return pairs;
};

/**
 * The parse every part's bytes are paired against. A message/rfc822 part stays
 * one leaf holding the raw forwarded message whatever its disposition, so the
 * forwarded message's own parts come only from parsing it in turn.
 */
const parsePartSource = (source: Buffer): Promise<ParsedMail> =>
	parseMail(source, { ignoreEmbedded: true });

/**
 * `mapBodyPartsToContent`, extended to forwarded messages. mailparser hands a
 * message/rfc822 part over as one attachment holding the raw forwarded
 * message, so the parts inside it have no bytes in the parse of the message
 * that carries it. Each forwarded message is parsed on its own and its parts are
 * paired against that parse, with their paths rebased so `<messagePath>.0` is the
 * forwarded message's root — the shape `walkMimeStructure` stores.
 *
 * A forwarded message that cannot be parsed keeps its own bytes, and the parts
 * inside it get none.
 *
 * Yields the parts of one message at a time, so a caller holds no more than that.
 */
export async function* mapMessagePartsToContent(
	bodyParts: readonly MapperInput[],
	source: Buffer,
	context: MapperContext = {},
): AsyncGenerator<BodyPartContentPair[]> {
	const unread = [{ prefix: "", parts: bodyParts, source }];
	for (let message = unread.pop(); message; message = unread.pop()) {
		const { prefix, parts } = message;
		const pairs = await parsePartSource(message.source).then(
			(parsed) => mapBodyPartsToContent(ownParts(parts), parsed, context),
			(error: unknown) => {
				if (prefix === "") throw error;
				context.logger?.warn(
					{
						messageId: context.messageId,
						partPath: prefix.slice(0, -1),
						error: inspect(error),
					},
					"body-part-mapper: forwarded message cannot be parsed; its parts are stored empty",
				);
				return mapBodyPartsToContent(ownParts(parts), { attachments: [] });
			},
		);
		for (const { partPath } of outermostMessages(parts)) {
			const raw = pairs.find((pair) => pair.partPath === partPath);
			const inner = encapsulatedParts(parts, partPath);
			if (!raw || inner.length === 0) continue;
			unread.push({
				prefix: `${prefix}${partPath}.`,
				parts: inner.map((part) => ({
					...part,
					partPath: part.partPath.slice(partPath.length + 1),
				})),
				source: raw.content,
			});
		}
		yield pairs.map((pair) => ({
			...pair,
			partPath: `${prefix}${pair.partPath}`,
		}));
	}
}

/**
 * Which sentinel vouches for the stored parts of a message, and whether parts
 * stored before it are to be overwritten. Only a message with a text file, a
 * delivery status, a forwarded message, a leaf without a size or two texts of one
 * kind could once store a leaf empty or with another leaf's bytes. Every other
 * message keeps the sentinel and the parts it has.
 */
export const materializedSentinelOf = (
	bodyParts: readonly MapperInput[],
): { partPath: string; overwrites: boolean } => {
	// The first of a kind holds the text of all, and was once another one.
	const texts = bodyParts
		.filter((part) => !part.isMultipart && part.disposition !== "attachment")
		.map(buildContentType)
		.filter((type) => type === "text/plain" || type === "text/html");
	const hasTextTwice = new Set(texts).size < texts.length;
	const onceStoredWrong = bodyParts.some((part) => {
		if (part.isMultipart) return false;
		const contentType = buildContentType(part);
		const isTextFile =
			part.disposition === "attachment" &&
			(contentType === "text/plain" || contentType === "text/html");
		return (
			isTextFile ||
			contentType === "message/delivery-status" ||
			isEncapsulatedMessage(part) ||
			part.sizeOctets === 0
		);
	});
	return onceStoredWrong || hasTextTwice
		? { partPath: MATERIALIZED_SENTINEL_V4_PART_PATH, overwrites: true }
		: { partPath: MATERIALIZED_SENTINEL_PART_PATH, overwrites: false };
};
