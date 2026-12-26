import type { IMessageRepository, MessageItem } from "@remit/data-ports";
import type { FlagPushLogger } from "./flag-push.js";
import { MailboxCursorPausedError } from "./mailbox-cursor.js";
import { isMessageGoneFromOpenMailbox } from "./message-presence.js";
import { isGivenBack } from "./placement-settled.js";
import type { IImapConnection } from "./types.js";

export interface ResolveExhaustedFlagPushDeps {
	messageService: Pick<IMessageRepository, "deleteIfPlacement">;
	log: FlagPushLogger;
}

export interface ResolveExhaustedFlagPushInput {
	/** Where the row stood when the caller read it; the delete holds only while it still does. */
	placement: Pick<MessageItem, "status" | "syncStatus" | "mailboxId" | "uid">;
	accountId: string;
	accountConfigId: string;
	messageId: string;
	flagName: string;
	uid: number;
	mailboxPath: string;
	getConnection: () => Promise<IImapConnection>;
}

export type FlagPushTerminalOutcome = "reconciled" | "broken";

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
 * 1. RECONCILED (expected) — the message no longer exists at its mailbox on
 *    IMAP, confirmed by {@link isMessageGoneFromOpenMailbox} rather than by a
 *    FETCH coming back empty. Per invariant 2, an external delete supersedes
 *    the marker entirely: `deleteIfPlacement` deletes the stale
 *    Message/ThreadMessage rows and the marker with them. When it deletes
 *    nothing, something else changed the row's place first. The marker stays,
 *    and the next sync round pushes it from there. A row whose move or delete
 *    was given up stays as well: the search for its mail settles that one.
 *    Metric only, no alarm — routine.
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
 * untagged EXPUNGE. It lands in BROKEN, and sync removes its row later. The
 * reverse mistake deletes live mail.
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
		const reconciled =
			!isGivenBack(input.placement) &&
			(await deps.messageService.deleteIfPlacement(
				messageId,
				input.placement,
				"MayReturn",
			));
		deps.log.info(
			{
				metric: "flag_push_stale_row_reconciled",
				accountId,
				accountConfigId,
				messageId,
				flagName,
				uid,
				mailboxPath,
				reconciled,
			},
			"Message no longer at its flag-push mailbox after retry exhaustion; its row and marker are removed, unless the row changed place meanwhile",
		);
		return { outcome: "reconciled" };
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
