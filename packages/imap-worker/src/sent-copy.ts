import { wireMessageId } from "@remit/data-ports/id";
import {
	contentHashOfStream,
	SENT_COPY_HEADERS,
} from "@remit/mailbox-service/content-hash";
import type { IImapConnection } from "@remit/mailbox-service/types";

export class SentCopyNotFoundError extends Error {
	constructor() {
		super("The mail server shows no copy of the sent mail in Sent yet");
		this.name = "SentCopyNotFoundError";
	}
}

/** A person can hide Sent from mail programs. All Mail has the copy too. */
const FOLDERS = ["\\sent", "\\all"];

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
	const mailboxes = await connection.listMailboxes();
	const folders = FOLDERS.flatMap((use) =>
		mailboxes.filter(({ attributes }) =>
			attributes.some((attribute) => attribute.toLowerCase() === use),
		),
	);
	for (const { fullPath } of folders) {
		// Selected anew: a session that has the folder open can miss a mail that just came.
		await connection.openBox(fullPath, true, true);
		const uids = await connection.search([
			["HEADER", "Message-ID", wireMessageId(messageIdValue)],
		]);
		for (const uid of uids) {
			const mail = await connection.openMessageBody(uid);
			if (
				mail &&
				(await contentHashOfStream(mail, SENT_COPY_HEADERS)) === contentHash
			)
				return uid;
		}
	}
	throw new SentCopyNotFoundError();
};
