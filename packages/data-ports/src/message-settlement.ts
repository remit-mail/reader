import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { MessageItem } from "./types.js";

/**
 * How long a `moving` or `deleting` row goes unwritten before nothing is left
 * to settle it: well past three attempts on a 60 s visibility timeout.
 */
export const STRANDED_PLACEMENT_AFTER_MILLIS = 60 * 60 * 1000;

export type MessageSettlementFields = Pick<
	MessageItem,
	"status" | "syncStatus" | "abandonedMutation"
>;

/**
 * Which mutation gave up on this row, and `none` where none did.
 *
 * Three pairs are the gate, and all are written only when the row is put back in its
 * folder (docs/architecture/imap-mutations.md R3): `active` + `pending` when the change
 * was refused, `active` + `failed` while no search has answered yet, and `abandoned`
 * when a search ended in doubt. A transient attempt writes `failed` too, on a row that
 * is still `moving` or `deleting`, and that says nothing. On `active` + `synced`,
 * `delete` marks a mail that a cut-off erase may have taken, and that is no give-up.
 * Every settle overwrites the gate, and the settle in `updateUid` clears
 * `abandonedMutation` alongside it.
 *
 * `abandonedMutation` behind that gate says WHICH mutation, which the row
 * otherwise cannot say: the hand-back sets `status` back to `active`, and
 * `status` was the field naming the mutation that was outstanding. Reading the
 * pair without it is how a move that handed back came to be reported to the
 * user as a failed delete, under a "Delete again" button (issue #1229).
 *
 * Outside the gate the field is `none` and says nothing, exactly as
 * `originalUid` says nothing once a placement has settled. Reading it
 * unconditionally would resurrect a give-up a later mutation has settled.
 *
 * A copy needs no such gate. It stands on the original, which never left its folder,
 * so `syncStatus` there says nothing about the copy. On an `active` row `copy` always
 * means that a copy the person asked for was not made.
 *
 * Two give-ups this deliberately does not name. `flag-push` never writes a
 * placement at all — its give-up lives on its own marker row and in an
 * operator alert. `placement-move-push` does restore the row when its push is
 * exhausted, and drops its marker with it, but leaves this field at `none`:
 * Remit's own classification move is not a mutation the user asked for, so a
 * per-message treatment for it would report a failure against an intent nobody
 * formed.
 */
export const abandonedMutationOf = (
	message: MessageSettlementFields,
): MessageItem["abandonedMutation"] =>
	message.syncStatus === MessageSyncStatus.abandoned ||
	(message.status === MessageStatus.active &&
		(message.syncStatus !== MessageSyncStatus.synced ||
			message.abandonedMutation === MessageMutation.copy))
		? message.abandonedMutation
		: MessageMutation.none;

/** A delete Remit refused to run or gave up on, having removed it locally first. */
export const hasAbandonedDelete = (message: MessageSettlementFields): boolean =>
	abandonedMutationOf(message) === MessageMutation.delete;

/** A move Remit gave up on, having already pointed the row at the destination. */
export const hasAbandonedMove = (message: MessageSettlementFields): boolean =>
	abandonedMutationOf(message) === MessageMutation.move;
