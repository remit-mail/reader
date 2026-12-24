import { wireMessageId } from "@remit/data-ports/id";
import { contentHashOfStream } from "@remit/mailbox-service/content-hash";
import type { IImapConnection } from "@remit/mailbox-service/types";

export class SentCopyNotFoundError extends Error {
	constructor() {
		super("The mail server shows no copy of the sent mail in Sent yet");
		this.name = "SentCopyNotFoundError";
	}
}

/**
 * The UID of the copy that the mail server filed in its own Sent folder. Only
 * equal content proves it: the server adds headers, so the size differs. It reads
 * a copy piece by piece, so one of any size can be compared. Nothing is written.
 */
export const findSentCopy = async (
	connection: Pick<
		IImapConnection,
		"listMailboxes" | "openBox" | "search" | "openMessageBody"
	>,
	messageIdValue: string,
	contentHash: string,
): Promise<number> => {
	const sent = (await connection.listMailboxes()).find(({ attributes }) =>
		attributes.some((attribute) => attribute.toLowerCase() === "\\sent"),
	);
	if (!sent) throw new SentCopyNotFoundError();
	// Selected anew: a session that has the folder open can miss a mail that just came.
	await connection.openBox(sent.fullPath, true, true);
	const uids = await connection.search([
		["HEADER", "Message-ID", wireMessageId(messageIdValue)],
	]);
	for (const uid of uids) {
		const mail = await connection.openMessageBody(uid);
		if (mail && (await contentHashOfStream(mail)) === contentHash) return uid;
	}
	throw new SentCopyNotFoundError();
};
