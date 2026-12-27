import type {
	IMessageRepository,
	MessageItem,
	PlacementPredicate,
} from "@remit/data-ports";
import { MessageMutation, MessageStatus } from "@remit/domain-enums";

export interface RestoreSourcePlacementDeps {
	messageService: Pick<IMessageRepository, "transitionPlacement">;
}

/** Whether the row was still owed a restore when this ran. */
export type RestoreSourcePlacementOutcome = "restored" | "superseded";

export interface RestoreSourcePlacementInput {
	messageId: string;
	sourceMailboxId: string;
	uid: number;
	/**
	 * What the row records about the mutation that will now never happen.
	 * `synced` where the row is a faithful projection of the source again and
	 * nothing was refused. `abandoned` where a mutation gave up on an answer, and
	 * `failed` where no search has said yet where the mail is (imap-mutations R3).
	 */
	syncStatus: MessageItem["syncStatus"];
	/**
	 * Which mutation gave up, for the row to carry alongside `abandoned` or `failed`. The
	 * hand-back is about to set `status` back to `active`, and `status` was the
	 * only field naming it — without this the client can see that something was
	 * abandoned and not what, which is how a move that handed back was reported
	 * as a failed delete (issue #1229). `none` accompanies `synced`,
	 * so the field never outlives its gate. A row that says that a copy of it was
	 * not made goes on saying it then.
	 */
	abandonedMutation: MessageItem["abandonedMutation"];
	/**
	 * What the row must still say, for a caller that settles only the mark it
	 * made itself. Omitted, any outstanding mutation is given back.
	 */
	expected?: PlacementPredicate;
}

/**
 * Put a row back on the pre-mutation source pair and hand its listing rows back
 * with it.
 *
 * `status: moving` has to be cleared here or the row is stuck: a give-up that
 * writes a sync status and returns leaves the row naming the destination with
 * the source's uid — the pair `placementBindingOf` calls a lie and
 * `MessagePlacementUnsettledError` refuses to act on. Nothing routine repairs it
 * (sync does not touch `status`, and the cursor rebuild's `updateUid` runs only
 * on a UIDVALIDITY change), so the message is undeletable and unmovable for good
 * (issue #1005).
 *
 * A transition, not a plain update (imap-mutations R3): the restore is only
 * owed while a mutation is still outstanding on the row, so the predicate is
 * `moving` or `deleting`. A row another lane has already settled — the
 * placement-move push runs off a standard queue and is ordered against nothing
 * on the account's FIFO — is the winner, and dragging it back to a source it
 * has since left is the corruption this predicate exists to refuse. The loser
 * writes nothing at all, listing rows included, and answers `superseded`.
 *
 * The caller must have evidence, not an inference: this writes a placement, and
 * a placement written on a guess binds live mail to a uid that names somebody
 * else's message. Three kinds of caller qualify, and nothing else does.
 *
 * A terminal resolver reaches here from {@link isMessageGoneFromOpenMailbox}
 * answering that the message is STILL at `sourceMailboxId`/`uid`, which makes
 * this the server's own answer rather than a revert on ambiguity (what PR #652
 * was pulled for).
 *
 * A paused-cursor caller reaches here from a `MailboxCursorPausedError` the
 * openBox guard threw before the outbound command was issued (issue #1203), and
 * restores the pre-mutation pair off its own event. On a FIRST delivery that is
 * not an inference but an undo: the command provably never left, so the row is
 * put back exactly as it was found. A redelivery cannot claim that — the
 * earlier attempt's tagged OK can be lost with the connection — so it asks
 * `probePausedPlacement` which folder holds the message and only reaches here
 * once the answer rules the destination out. Either way the source mailbox needed
 * a cursor rebuild, which matches its rows by Message-ID and adjudicates the
 * uid. While the rebuild is still to come, handing the row back is what puts it
 * in the set the rebuild walks, since a row still naming the destination is in
 * neither folder's. The rebuild can also be over by now. The `uid` in the
 * predicate makes that safe: a row the rebuild gave another uid no longer
 * matches, so nothing is written.
 *
 * A caller whose source folder is gone puts the row back there because no uid in
 * that folder names a mail any more. A sync then finds the row by its mail.
 *
 * A row another path deleted while the probe was in flight has nothing left to
 * restore, and it fails the predicate like any other row that is no longer
 * owed one.
 */
export const restoreSourcePlacement = async (
	deps: RestoreSourcePlacementDeps,
	input: RestoreSourcePlacementInput,
): Promise<RestoreSourcePlacementOutcome> => {
	const { messageId, sourceMailboxId, uid, syncStatus, abandonedMutation } =
		input;

	const restored = await deps.messageService.transitionPlacement(
		messageId,
		input.expected ?? {
			status: [MessageStatus.moving, MessageStatus.deleting],
			uid,
		},
		{
			mailboxId: sourceMailboxId,
			uid,
			status: MessageStatus.active,
			syncStatus,
			abandonedMutation:
				abandonedMutation === MessageMutation.none
					? "NoneButCopy"
					: abandonedMutation,
			listedAt: { mailboxId: sourceMailboxId, uid },
		},
	);
	return restored ? "restored" : "superseded";
};
