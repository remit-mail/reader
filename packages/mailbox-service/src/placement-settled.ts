import type { MessageItem } from "@remit/data-ports";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";

/**
 * Whether the message row's placement is still an unconfirmed local write
 * (issue #496). While a move is in flight the row carries the destination in
 * `mailboxId` but the SOURCE folder's `uid` — the pair is only made consistent
 * when the IMAP move confirms and `updateUid` writes the destination's COPYUID.
 * Any dependent mutation that resolves a folder and a uid from such a row
 * therefore addresses the destination's OWN message at that uid: a different
 * message, on a mailbox Remit is never the only client of.
 *
 * `syncStatus` is not the signal. An ordinary freshly-synced inbound row is
 * `pending` forever (nothing on the inbound path promotes it), so keying off it
 * defers every outbound mutation in the product. `status` is what an actual
 * mutation writes and what settling clears.
 *
 * Both in-flight states count, per the R3 state table: a delete points the row
 * at Trash with the source's uid exactly as a move points it at the
 * destination, so a dependent mutation that reads a `deleting` row resolves the
 * same mismatched pair. Reading `moving` alone let a move enqueued behind a
 * delete bind to the row mid-delete and be dropped when the delete settled.
 */
export const isPlacementUnsettled = (
	message: Pick<MessageItem, "status">,
): boolean =>
	message.status === MessageStatus.moving ||
	message.status === MessageStatus.deleting;

/**
 * Whether a move, a delete or a filing gave up on this row while nobody knows where
 * the mail is. Its UID may have left the folder. The rounds of both folders settle
 * it: the mail takes the row along to where it arrived, with its labels, or the row
 * goes. An earlier version wrote `abandoned` for it.
 */
export const isGivenBack = (
	message: Pick<MessageItem, "status" | "syncStatus">,
): boolean =>
	message.status === MessageStatus.active &&
	(message.syncStatus === MessageSyncStatus.failed ||
		message.syncStatus === MessageSyncStatus.abandoned);

/**
 * The `syncStatus` of a row whose move or delete was refused. It is the one of an
 * ordinary mail, because the row is one: its mail is in the folder, and when another
 * program takes it later, a sync treats it like any other. Only
 * `abandonedMutation` says that the change was not made.
 */
export const REFUSED_SYNC_STATUS = MessageSyncStatus.pending;

export const isRefused = (
	message: Pick<MessageItem, "status" | "syncStatus" | "abandonedMutation">,
): boolean =>
	message.status === MessageStatus.active &&
	message.syncStatus === REFUSED_SYNC_STATUS &&
	(message.abandonedMutation === MessageMutation.move ||
		message.abandonedMutation === MessageMutation.delete);

/**
 * Whether a permanent delete of this one message is what the row waits for.
 * Empty Trash marks its rows `deleting` too, with `none`, and neither may take
 * over or undo the other's mark (imap-mutations R3).
 */
export const awaitsOwnErase = (
	message: Pick<MessageItem, "status" | "abandonedMutation">,
): boolean =>
	message.status === MessageStatus.deleting &&
	message.abandonedMutation === MessageMutation.delete;

/**
 * Whether the mail server refused an Empty Trash for now that had marked this row.
 * The scheduler sends that Empty Trash once more and takes the mark away. It gives back
 * a row without it, because then nobody knows what became of the job.
 */
export const isEmptiedLater = (
	message: Pick<MessageItem, "status" | "syncStatus" | "abandonedMutation">,
): boolean =>
	message.status === MessageStatus.deleting &&
	message.abandonedMutation === MessageMutation.none &&
	message.syncStatus === MessageSyncStatus.failed;

/**
 * Whether a job has claimed the row to erase its mail (`claimForErase`). The
 * erase may have left for the server, so only the server's answer ends it: the
 * mail is gone, or the server refuses to erase it. A give-back that has no such
 * answer has to leave the row alone (imap-mutations R3).
 */
export const isBeingErased = (
	message: Pick<MessageItem, "status" | "syncStatus" | "abandonedMutation">,
): boolean =>
	awaitsOwnErase(message) && message.syncStatus === MessageSyncStatus.synced;

/**
 * Whether the row's `uid` belongs to a folder other than the one `mailboxId`
 * names — the state that makes the pair a lie rather than merely incomplete.
 *
 * The optimistic half of a move is the only writer of this shape: it points the row at the
 * destination and records the pre-move pair, leaving `uid` untouched until the
 * server confirms and `updateUid` replaces it. A row with no `originalUid` was
 * never moved, so its uid names nothing but itself.
 *
 * Answered without reference to `status`, because `status` is not what clears
 * it: `updateUid` does, dropping `originalUid` in the same statement that
 * writes the destination's own, and a restore does by pointing `mailboxId`
 * back at `originalMailboxId`. An operation that rewrites `status` on its way
 * past — Empty Trash marking a whole folder `deleting` — leaves the pair
 * untouched, so anything that resolves a uid off a row it did not settle
 * itself asks this rather than the binding below (issue #1217).
 */
export const carriesForeignUid = <
	T extends Pick<
		MessageItem,
		"mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
>(
	message: T,
): message is T & { originalMailboxId: string; originalUid: number } =>
	message.originalUid !== undefined &&
	message.originalUid === message.uid &&
	message.originalMailboxId !== undefined &&
	message.originalMailboxId !== message.mailboxId;

/**
 * The folder the row's `uid` is a uid in: the source while a move has not
 * confirmed, otherwise the folder the row is in. A command by uid is only safe in this folder; in any other the
 * same number names a different message.
 */
export const uidMailboxIdOf = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): string =>
	carriesForeignUid(message) ? message.originalMailboxId : message.mailboxId;

/**
 * Whether the move the row waits for is the one between these two folders. An
 * event that finds another move, or none, is a redelivery and has nothing to do.
 */
export const awaitsMoveBetween = (
	message: Pick<MessageItem, "status" | "mailboxId" | "originalMailboxId">,
	sourceMailboxId: string,
	destinationMailboxId: string,
): boolean =>
	message.status === MessageStatus.moving &&
	message.mailboxId === destinationMailboxId &&
	message.originalMailboxId === sourceMailboxId;

export const bindsForeignUid = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): boolean => isPlacementUnsettled(message) && carriesForeignUid(message);

/**
 * `in_flight` — a mutation is still working on the row, so waiting resolves it.
 * That includes a row mid-retry: `message-move` and `message-delete` write
 * `syncStatus: failed` on an ordinary transient attempt and re-throw for
 * redelivery, so a failed attempt is a mutation about to succeed and the settle
 * ceiling is exactly what it is for (imap-mutations R3).
 *
 * There is no give-up member, because a give-up cannot reach here: it
 * is written only alongside `status: active` (a hand-back), and the row it leaves
 * names a placement the server confirmed — so it binds `consistent` and no dependent mutation is refused on
 * account of it. A mutation that exhausts its budget settles the row against
 * IMAP rather than leaving a mismatched pair behind (#1005).
 */
export type PlacementBinding = "consistent" | "in_flight";

export const placementBindingOf = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): PlacementBinding => (bindsForeignUid(message) ? "in_flight" : "consistent");

export interface PlacementSettleOptions {
	timeoutMs: number;
	pollMs: number;
}

/**
 * Block a dependent mutation until the row's placement settles, then hand back
 * the confirmed row — the wait half of docs/architecture/imap-mutations.md R2.
 * A move ordinarily settles in well under a second, so blocking is the cheap
 * option the doc's default guidance names. The row comes back still unsettled
 * when the deadline passes; the caller decides what a dependency that never
 * settled means for it.
 */
export const waitForPlacementToSettle = async (
	messageService: { get(messageId: string): Promise<MessageItem> },
	messageId: string,
	{ timeoutMs, pollMs }: PlacementSettleOptions,
): Promise<MessageItem> => {
	const deadline = Date.now() + timeoutMs;
	let message = await messageService.get(messageId);
	while (isPlacementUnsettled(message) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, pollMs));
		message = await messageService.get(messageId);
	}
	return message;
};
