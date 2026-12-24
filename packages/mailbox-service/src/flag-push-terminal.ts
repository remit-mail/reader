import type {
	IMessageFlagPushRepository,
	IMessageRepository,
	MessageItem,
} from "@remit/data-ports";
import type { FlagPushLogger } from "./flag-push.js";
import { isMessageGoneFromOpenMailbox } from "./message-presence.js";
import type { IImapConnection } from "./types.js";

export interface ResolveExhaustedFlagPushDeps {
	messageService: Pick<IMessageRepository, "deleteIfPlacement">;
	markerService: Pick<IMessageFlagPushRepository, "find" | "updateState">;
	log: FlagPushLogger;
}

export interface ResolveExhaustedFlagPushInput {
	/** Where the row stood when the caller read it; the delete holds only while it still does. */
	placement: Pick<MessageItem, "status" | "mailboxId" | "uid">;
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
 *    nothing, something else changed the row's place first. Then the marker
 *    goes back to `pending`, and the next sync round pushes it from there.
 *    Metric only, no alarm — routine.
 * 2. BROKEN — the message still exists, but the flag push keeps failing.
 *    Broken code or a broken account, not a transient blip. The marker is
 *    left in place (not cleared) — while pending, resync never reverts the
 *    local flag (invariant 3 of this issue's own spec), so leaving it does
 *    not risk correctness, and dropping it here would discard the only
 *    record that IMAP still owes this push. Logged with an `alert`-shaped
 *    entry for an operator alarm; never re-thrown (terminal — the caller acks
 *    either way, since retrying a stale or permanently-broken push can never
 *    succeed).
 *
 * An operator reading `flag_push_failed` should know one case where the
 * message is not actually there: a message another client expunged
 * mid-session can answer an empty FETCH while the server still lists its UID
 * in SEARCH, until it is allowed to send the untagged EXPUNGE. That message
 * lands in BROKEN, and BROKEN is terminal — the marker stays pending and the
 * alert stands until someone clears it. The reverse mistake deletes live
 * mail, so the cost is paid deliberately: a stale alert is recoverable, a
 * deleted message is not.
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
	await connection.openBox(mailboxPath, true);

	if (await isMessageGoneFromOpenMailbox(connection, uid)) {
		const reconciled = await deps.messageService.deleteIfPlacement(
			messageId,
			input.placement,
		);
		if (!reconciled && (await deps.markerService.find(messageId, flagName))) {
			await deps.markerService.updateState(messageId, flagName, "pending");
		}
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
		"Flag push could not be pushed to IMAP after retry exhaustion; message still exists — marker left pending for operator investigation",
	);
	return { outcome: "broken" };
};
