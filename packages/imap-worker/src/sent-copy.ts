import { wireMessageId } from "@remit/data-ports/id";
import {
	contentHashOfStream,
	SENT_COPY_HEADERS,
} from "@remit/mailbox-service/content-hash";
import type { IImapConnection } from "@remit/mailbox-service/types";

/** A person can hide Sent from mail programs. All Mail has the copy too. */
const FOLDERS = ["\\sent", "\\all"];

const SECOND_MS = 1000;
const DAY_MS = 24 * 60 * 60 * SECOND_MS;

type Connection = Pick<
	IImapConnection,
	| "listMailboxes"
	| "openBox"
	| "search"
	| "fetchEnvelopeSnapshots"
	| "openMessageBody"
>;

/** Finds the copy in the folder that is open. */
type CopyFinder = (
	connection: Connection,
	messageIdValue: string,
) => Promise<number | undefined>;

/**
 * Only equal content proves it: the server adds headers, so the size differs. It
 * reads a copy piece by piece, so one of any size can be compared.
 */
const byContent =
	(contentHash: string): CopyFinder =>
	async (connection, messageIdValue) => {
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
		return undefined;
	};

const headerOf = async (
	connection: Connection,
	uid: number,
	name: string,
): Promise<string | undefined> => {
	let start = "";
	for await (const piece of (await connection.openMessageBody(uid)) ?? []) {
		start += (piece as Buffer).toString("latin1");
		if (/\r?\n\r?\n/.test(start)) break;
	}
	const [headers = ""] = start.split(/\r?\n\r?\n/, 1);
	return new RegExp(`^${name}:\\s*(\\S+)`, "im").exec(headers)?.[1];
};

/**
 * For a server that writes the mail anew and can give it another Message-ID. Then
 * this header of the copy has the one that remit gave.
 *
 * A mail that is sent again keeps its id, so one with a Date from before this
 * send is another mail. The header isn't searched for, because a server can say
 * that no mail has it.
 */
export const byIdHeader =
	(header: string, sendStartedAt: number): CopyFinder =>
	async (connection, messageIdValue) => {
		const id = wireMessageId(messageIdValue);
		// A Date has no milliseconds.
		const from = Math.floor(sendStartedAt / SECOND_MS) * SECOND_MS;
		const mails = await connection.fetchEnvelopeSnapshots(
			await connection.search([["SINCE", new Date(from - DAY_MS)]]),
		);
		for (const { uid, envelope } of mails) {
			if (!envelope || !(Date.parse(envelope.date) >= from)) continue;
			if (
				envelope.messageId === id ||
				(await headerOf(connection, uid, header)) === id
			)
				return uid;
		}
		return undefined;
	};

/** `idHeader` is the provider's `sentCopyIdHeader`. */
export const sentCopyFinder = (
	contentHash: string,
	idHeader: string | undefined,
	sendStartedAt: number | undefined,
): CopyFinder => {
	if (!idHeader) return byContent(contentHash);
	if (!sendStartedAt) throw new Error("A sent mail has no claim");
	return byIdHeader(idHeader, sendStartedAt);
};

/**
 * The UID of the copy that the mail server filed in its own Sent folder. Nothing
 * is written.
 */
export const findSentCopy = async (
	connection: Connection,
	messageIdValue: string,
	find: CopyFinder,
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
		const uid = await find(connection, messageIdValue);
		if (uid !== undefined) return uid;
	}
	throw new Error("The mail server shows no copy of the sent mail in Sent yet");
};
