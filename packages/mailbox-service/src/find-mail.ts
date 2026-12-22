import type {
	IMessageRepository,
	IThreadMessageRepository,
} from "@remit/data-ports";
import { isValidMessageId } from "@remit/data-ports/id";
import {
	type ContentComparisonDeps,
	matchContent,
	storedHashOf,
} from "./identify-sightings.js";
import {
	couldBeSameMail,
	isSameEnvelopeAndSize,
	sightedMailOf,
} from "./mail-identity.js";
import type { IImapConnection } from "./types.js";

export type MailSearch =
	| { kind: "Found"; uid: number }
	/**
	 * A mail with the Message-ID and Date of the one searched for, and other
	 * content: the server rewrote it, or it is another mail. A caller whose own
	 * MOVE took the mail there follows it, because to call it absent would remove
	 * the row with its labels over a hash that differs.
	 */
	| { kind: "Rewritten"; uid: number }
	/** The folder answered, and holds no such mail. */
	| { kind: "Absent" }
	/**
	 * The folder was never asked: the mail has no Message-ID and no body was
	 * ever stored, so nothing would recognise it. Its silence says nothing.
	 */
	| { kind: "Unsearchable" };

/** Asks a folder, on the connection given, which UID one stored mail has there. */
export type MailFinder = (
	connection: IImapConnection,
	mailboxPath: string,
) => Promise<MailSearch>;

export interface FindMailDeps extends ContentComparisonDeps {
	messageService: Pick<IMessageRepository, "get" | "update">;
	threadMessageService: Pick<IThreadMessageRepository, "findByMessageId">;
}

/**
 * Finds a stored mail in a folder after the server moved or copied it without
 * saying which UID it got: by its Message-ID, or by its exact size when it has
 * none. Each hit is held against the row by envelope, and by content when that
 * leaves doubt. Read-only (EXAMINE, not SELECT) — a verification probe, never a
 * write.
 *
 * It answers the HIGHEST matching uid: uids ascend with arrival inside a
 * UIDVALIDITY, so a copy that has just landed outranks every copy of the same
 * mail the folder already held (issue #1122). Where nothing was delivered, the
 * highest is simply the newest copy that was there before, and a caller that has
 * not ruled that case out binds itself to that one.
 */
export const mailFinderFor =
	(
		deps: FindMailDeps,
		accountConfigId: string,
		messageId: string,
	): MailFinder =>
	async (connection, mailboxPath) => {
		const [message] = await deps.messageService.get([messageId]);
		const listing = await deps.threadMessageService.findByMessageId(
			accountConfigId,
			messageId,
		);
		if (!message || !listing) return { kind: "Unsearchable" };

		const { messageIdHeader, sentDate, fromEmail, subject } = listing;
		let row = { ...message, messageIdHeader, sentDate, fromEmail, subject };
		const named = isValidMessageId(messageIdHeader);
		if (!named) {
			row = { ...row, contentHash: await storedHashOf(deps, row) };
			if (row.contentHash === undefined) return { kind: "Unsearchable" };
		}

		await connection.openBox(mailboxPath, true);
		const uids = await connection.search(
			named
				? [["HEADER", "Message-ID", messageIdHeader]]
				: [
						["LARGER", row.rfc822Size - 1],
						["SMALLER", row.rfc822Size + 1],
					],
		);
		if (uids.length === 0) return { kind: "Absent" };

		const hits = await connection.fetchEnvelopeSnapshots(uids);
		if (hits.filter((hit) => hit.envelope).length < uids.length) {
			throw new Error(
				`FETCH returned no envelope for some of the mail found in ${mailboxPath}`,
			);
		}
		let rewritten: number | undefined;
		for (const hit of hits.sort((a, b) => b.uid - a.uid)) {
			const mail = sightedMailOf(hit);
			if (named && isSameEnvelopeAndSize(mail, row)) {
				return { kind: "Found", uid: hit.uid };
			}
			if (!named && !couldBeSameMail(mail, row)) continue;
			row = { ...row, contentHash: await storedHashOf(deps, row) };
			const match = await matchContent(deps, mail, [row], () =>
				connection.fetchMessageBody(hit.uid),
			);
			if (match.kind === "Same") return { kind: "Found", uid: hit.uid };
			if (named && couldBeSameMail(mail, row)) rewritten ??= hit.uid;
		}
		return rewritten === undefined
			? { kind: "Absent" }
			: { kind: "Rewritten", uid: rewritten };
	};
