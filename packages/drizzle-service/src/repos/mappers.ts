import type {
	BodyPartItem,
	BodyPartParameterItem,
	EnvelopeAddressItem,
	EnvelopeItem,
	MessageReferenceItem,
	RawMessageStorageItem,
} from "@remit/data-ports";
import { byPartPath } from "@remit/data-ports/message-parts";
import type {
	bodyPartParameterTable,
	bodyPartTable,
	envelopeAddressTable,
	envelopeTable,
	messageReferenceTable,
	rawMessageStorageTable,
} from "../schema/message-data.js";

export function toEnvelopeItem(
	row: typeof envelopeTable.$inferSelect,
): EnvelopeItem {
	return {
		envelopeId: row.envelopeId,
		messageId: row.messageId,
		dateValue: row.dateValue,
		dateRaw: row.dateRaw,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.subject !== null ? { subject: row.subject } : {}),
		...(row.messageIdValue !== null
			? { messageIdValue: row.messageIdValue }
			: {}),
	};
}

export function toMessageReferenceItem(
	row: typeof messageReferenceTable.$inferSelect,
): MessageReferenceItem {
	return {
		messageReferenceId: row.messageReferenceId,
		messageId: row.messageId,
		envelopeId: row.envelopeId,
		messageIdValue: row.messageIdValue,
		referenceType: row.referenceType,
		referenceOrder: row.referenceOrder,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function toEnvelopeAddressItem(
	row: typeof envelopeAddressTable.$inferSelect,
): EnvelopeAddressItem {
	return {
		envelopeAddressId: row.envelopeAddressId,
		messageId: row.messageId,
		addressId: row.addressId,
		normalizedEmail: row.normalizedEmail,
		addressRole: row.addressRole,
		addressOrder: row.addressOrder,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.displayName !== null ? { displayName: row.displayName } : {}),
	};
}

function toBodyPartItem(row: typeof bodyPartTable.$inferSelect): BodyPartItem {
	return {
		bodyPartId: row.bodyPartId,
		messageId: row.messageId,
		partPath: row.partPath,
		mediaType: row.mediaType,
		mediaSubtype: row.mediaSubtype,
		transferEncoding: row.transferEncoding,
		sizeOctets: row.sizeOctets,
		isMultipart: row.isMultipart,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.parentBodyPartId !== null
			? { parentBodyPartId: row.parentBodyPartId }
			: {}),
		...(row.contentId !== null ? { contentId: row.contentId } : {}),
		...(row.contentDescription !== null
			? { contentDescription: row.contentDescription }
			: {}),
		...(row.lineCount !== null ? { lineCount: row.lineCount } : {}),
		...(row.md5Hash !== null ? { md5Hash: row.md5Hash } : {}),
		...(row.disposition !== null ? { disposition: row.disposition } : {}),
		...(row.dispositionFilename !== null
			? { dispositionFilename: row.dispositionFilename }
			: {}),
		...(row.language !== null ? { language: row.language } : {}),
		...(row.location !== null ? { location: row.location } : {}),
		...(row.multipartSubtype !== null
			? { multipartSubtype: row.multipartSubtype }
			: {}),
	};
}

/** In mail order: the index lists a message's parts by a hash of their path. */
export function toBodyPartItems(
	rows: (typeof bodyPartTable.$inferSelect)[],
	parameters: (typeof bodyPartParameterTable.$inferSelect)[],
): BodyPartItem[] {
	const starts = new Map(
		parameters
			.filter((row) => row.parameterName.toLowerCase() === "start")
			.map((row) => [
				row.bodyPartId,
				row.parameterValue.replace(/^<+|>+$/g, ""),
			]),
	);
	return rows
		.map((row) => {
			const startContentId = starts.get(row.bodyPartId);
			return {
				...toBodyPartItem(row),
				...(startContentId !== undefined ? { startContentId } : {}),
			};
		})
		.sort(byPartPath);
}

export function toBodyPartParameterItem(
	row: typeof bodyPartParameterTable.$inferSelect,
): BodyPartParameterItem {
	return {
		bodyPartParameterId: row.bodyPartParameterId,
		messageId: row.messageId,
		bodyPartId: row.bodyPartId,
		parameterName: row.parameterName,
		parameterValue: row.parameterValue,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function toRawMessageStorageItem(
	row: typeof rawMessageStorageTable.$inferSelect,
): RawMessageStorageItem {
	return {
		rawStorageId: row.rawStorageId,
		messageId: row.messageId,
		storageType: row.storageType,
		storageLocation: row.storageLocation,
		storageKey: row.storageKey,
		sizeBytes: row.sizeBytes,
		checksumSha256: row.checksumSha256,
		contentEncoding: row.contentEncoding,
		storedAt: row.storedAt,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}),
	};
}
