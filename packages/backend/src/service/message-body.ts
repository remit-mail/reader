import type { DescribeMessageResponse } from "@remit/api-openapi-types";
import {
	type MessagePart,
	renderablePart,
} from "@remit/data-ports/message-parts";
import type { StorageService } from "@remit/storage-service";

/**
 * A larger text stays out of the description, and the client reads it from its
 * `contentUrl`. Carrying a text holds four to six times its size while the
 * answer is built, so one of 25 MiB does not fit a host with 128 MB, and a
 * Lambda answer ends at 6 MB. Only the stored bytes tell the size: the pictures
 * inside a mail are part of its stored HTML, and `sizeOctets` leaves them out.
 */
const MAX_CARRIED_BYTES = 1024 * 1024;

export interface DescribedPart extends MessagePart {
	isMultipart: boolean;
	disposition?: string;
}

/**
 * The text of the part a client shows, as storage holds it now. A read and
 * nothing else: a part that is not stored is `Pending` and stays that way.
 */
export const readMessageBody = async (
	storage: Pick<StorageService, "retrieveBodyPart">,
	ids: { accountConfigId: string; accountId: string; messageId: string },
	parts: readonly DescribedPart[],
): Promise<DescribeMessageResponse["body"]> => {
	const part = renderablePart(parts);
	if (!part) return { state: "None" };
	const { partPath } = part;
	const stored = await storage.retrieveBodyPart(
		ids.accountConfigId,
		ids.accountId,
		ids.messageId,
		partPath,
	);
	if (!stored) return { state: "Pending", partPath };
	if (stored.byteLength > MAX_CARRIED_BYTES) return undefined;
	// Decodes as the browser decodes the content URL: a byte order mark goes.
	return {
		state: "Ready",
		partPath,
		content: new TextDecoder().decode(stored),
	};
};
