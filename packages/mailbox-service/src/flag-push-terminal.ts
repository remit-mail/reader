import type { FlagPushLogger } from "./flag-push.js";
import { MailboxCursorPausedError } from "./mailbox-cursor.js";
import { isMessageGoneFromOpenMailbox } from "./message-presence.js";
import type { IImapConnection } from "./types.js";

export interface ResolveExhaustedFlagPushDeps {
	log: FlagPushLogger;
}

export interface ResolveExhaustedFlagPushInput {
	accountId: string;
	accountConfigId: string;
	messageId: string;
	flagName: string;
	uid: number;
	mailboxPath: string;
	getConnection: () => Promise<IImapConnection>;
}

export type FlagPushTerminalOutcome = "departed" | "broken";

export interface ResolveExhaustedFlagPushResult {
	outcome: FlagPushTerminalOutcome;
}

/**
 * Resolve a FLAG_PUSH failure that has exhausted the delivering queue's
 * redelivery budget into exactly one of two terminal outcomes, mirroring
 * `resolveExhaustedPlacementMoveFailure` (#1289) and
 * `resolveExhaustedBodySyncFailures` (#1270) for the same failure taxonomy
 * (epic #1281 invariant 3) — no third, softer outcome.
 *
 * 1. DEPARTED (expected) — the message is no longer in its folder, confirmed by
 *    {@link isMessageGoneFromOpenMailbox} rather than by a FETCH coming back
 *    empty. One folder can't say whether the mail is gone or in another folder,
 *    so the row and the marker stay, and the caller asks for the search of every
 *    folder. When that finds the mail, a sync round pushes the marker there.
 *    When no folder has it, the marker goes with the row. Routine, no alarm.
 * 2. BROKEN — the server answers and the message still exists, or its folder
 *    does not open, but the flag push keeps failing. The caller undoes the
 *    change, so the person sees that the server didn't take it. Logged with an
 *    `alert`-shaped entry for an operator alarm; never re-thrown.
 *
 * It throws when the server cannot be asked, or when `getConnection` guards the
 * folder's cursor and the server renumbered the folder: then the UID names
 * another mail or none. The marker stays, and the next sync round that reaches
 * the server pushes it again.
 *
 * A message another client expunged mid-session can answer an empty FETCH while
 * the server still lists its UID in SEARCH, until it is allowed to send the
 * untagged EXPUNGE. It lands in BROKEN, and a sync round has its mail searched
 * for later.
 */
export const resolveExhaustedFlagPushFailure = async (
	deps: ResolveExhaustedFlagPushDeps,
	input: ResolveExhaustedFlagPushInput,
): Promise<ResolveExhaustedFlagPushResult> => {
	const {
		accountId,
		accountConfigId,
		messageId,
		flagName,
		uid,
		mailboxPath,
		getConnection,
	} = input;

	const connection = await getConnection();
	const isGone = await connection
		.openBox(mailboxPath, true)
		.then(() => isMessageGoneFromOpenMailbox(connection, uid))
		.catch((error: unknown) => {
			if (
				!connection.isConnected ||
				error instanceof MailboxCursorPausedError
			) {
				throw error;
			}
			return false;
		});

	if (isGone) {
		deps.log.info(
			{
				accountId,
				accountConfigId,
				messageId,
				flagName,
				uid,
				mailboxPath,
			},
			"Message no longer at its flag-push mailbox after retry exhaustion; its row and marker stay",
		);
		return { outcome: "departed" };
	}

	deps.log.error(
		{
			alert: "flag_push_failed",
			accountId,
			accountConfigId,
			messageId,
			flagName,
			uid,
			mailboxPath,
		},
		"Flag push could not be pushed to IMAP after retry exhaustion; the change is undone",
	);
	return { outcome: "broken" };
};
