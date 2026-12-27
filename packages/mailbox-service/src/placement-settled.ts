import type { IMessageRepository, MessageItem } from "@remit/data-ports";
import { deriveCopyMessageIds } from "@remit/data-ports/id";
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
 * Whether a move, a delete or a search was given up on this row while nobody knows
 * where the mail is: the search ended in doubt (`isGivenUp`) or has no answer yet
 * (`failed`). Its UID may have left the folder, and only the search of a PLACEMENT_MOVE_PUSH, which asks every folder,
 * may say that the mail is gone.
 */
export const isGivenBack = (
	message: Pick<MessageItem, "status" | "syncStatus">,
): boolean =>
	isGivenUp(message) ||
	(message.status === MessageStatus.active &&
		message.syncStatus === MessageSyncStatus.failed);

/**
 * Whether the search for a row that was given back ended in doubt. No sync asks for
 * it again.
 */
export const isGivenUp = (
	message: Pick<MessageItem, "status" | "syncStatus">,
): boolean =>
	message.status === MessageStatus.active &&
	message.syncStatus === MessageSyncStatus.abandoned;

/**
 * The `syncStatus` of a row whose move or delete was refused. It is the one of an
 * ordinary mail, because the row is one: its mail is in the folder, and when another
 * program takes it later, a sync and the search treat it like any other. Only
 * `abandonedMutation` says that the change was not made. A change that a rebuild of the
 * folder interrupted has it too when nothing proves where the mail is, and not
 * `failed`, which the search takes for a mail that was found gone.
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
 * Whether an erase of this mail began and nobody knows how it ended. A job claimed
 * the row (`isBeingErased`), or found the mail gone from the folder after that and
 * put the row back in the list. The person said yes to the erase, so a search that
 * finds the mail nowhere removes the row, also one with labels. A row that follows
 * its mail, or that a new move or delete takes, is no longer one of these.
 */
export const mayBeErased = (
	message: Pick<MessageItem, "syncStatus" | "abandonedMutation">,
): boolean =>
	message.syncStatus === MessageSyncStatus.synced &&
	message.abandonedMutation === MessageMutation.delete;

/**
 * Whether the row's `uid` belongs to a folder other than the one `mailboxId`
 * names — the state that makes the pair a lie rather than merely incomplete.
 *
 * The optimistic half of a move is the only writer of this shape: it points the row at the
 * destination and records the pre-move pair, leaving `uid` untouched until the
 * server confirms and `updateUid` replaces it. A row with no `originalUid` was
 * never moved, so its uid names nothing but itself — a freshly copied row is
 * `moving` with `uid: 0` until COPYUID lands, which is a uid that is not ready,
 * not a uid that names somebody else's message.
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
 * A `moving` row that does not say which folder it left. Its uid is one of no
 * folder: it may be the source's, and nobody knows the source.
 *
 * A fresh copy is one, at `uid: 0` until COPYUID lands (#1387). So is a row of
 * the release before, whose undo of a spam report cleared the source while the
 * move still waited. `redriveStrandedPlacements` settles the second kind.
 */
export const lacksSource = (
	message: Pick<MessageItem, "status" | "originalMailboxId">,
): boolean =>
	message.status === MessageStatus.moving && !message.originalMailboxId;

/**
 * The folder the row's `uid` is a uid in: the source while a move has not
 * confirmed, otherwise the folder the row is in, and none for a row that lost
 * its source. A command by uid is only safe in this folder; in any other the
 * same number names a different message.
 */
export const uidMailboxIdOf = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): string | undefined => {
	if (lacksSource(message)) return undefined;
	return carriesForeignUid(message)
		? message.originalMailboxId
		: message.mailboxId;
};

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

/**
 * Which of these messages the server still has to make a copy of, so that an
 * erase would lose the copy. The id of a copy is one of `deriveCopyMessageIds` of its
 * source and its folder, so the row of the copy says which message it is made from.
 *
 * An erase marks its message first and asks this after. `copyMessage` stores the
 * copy first and looks at the mark after. So one of the two sees the other.
 */
export const sourcesOfWaitingCopies = async (
	messageService: Pick<IMessageRepository, "listWaitingCopies">,
	accountId: string,
	messageIds: readonly string[],
): Promise<Set<string>> => {
	return sourcesOf(
		await messageService.listWaitingCopies(accountId),
		messageIds,
	);
};

const sourcesOf = (
	copies: readonly Pick<MessageItem, "messageId" | "mailboxId">[],
	messageIds: readonly string[],
): Set<string> => {
	const copyIds = new Set(copies.map(({ messageId }) => messageId));
	const folders = [...new Set(copies.map(({ mailboxId }) => mailboxId))];
	return new Set(
		messageIds.filter((messageId) =>
			folders.some((mailboxId) =>
				deriveCopyMessageIds(messageId, mailboxId).some((id) =>
					copyIds.has(id),
				),
			),
		),
	);
};

export const bindsForeignUid = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): boolean => isPlacementUnsettled(message) && carriesForeignUid(message);

/**
 * `in_flight` — a mutation is still working on the row, so waiting resolves it.
 * That includes a row mid-retry: `message-move`, `message-delete` and
 * `message-copy` write `syncStatus: failed` on an ordinary transient attempt
 * and re-throw for redelivery, so a failed attempt is a mutation about to
 * succeed and the settle ceiling is exactly what it is for (imap-mutations R3).
 * It also includes a row that has no uid in any folder, such as a fresh copy.
 *
 * There is no give-up member, because a give-up cannot reach here: it
 * is written only alongside `status: active` (a hand-back) or `deleted` (a copy
 * that never existed), and the row it leaves names a placement the server
 * confirmed — so it binds `consistent` and no dependent mutation is refused on
 * account of it. A mutation that exhausts its budget settles the row against
 * IMAP rather than leaving a mismatched pair behind (#1005).
 */
export type PlacementBinding = "consistent" | "in_flight";

export const placementBindingOf = (
	message: Pick<
		MessageItem,
		"status" | "mailboxId" | "uid" | "originalMailboxId" | "originalUid"
	>,
): PlacementBinding =>
	bindsForeignUid(message) || lacksSource(message) ? "in_flight" : "consistent";

/**
 * Whether a move or copy into or out of this folder still has to reach the
 * server.
 *
 * A folder delete marks its folder first and asks this after. A move is written
 * only while neither of its folders has that mark, and `copyMessage` looks for
 * the mark after it stored the copy. So one of the two sees the other.
 */
export const hasMailOnTheWay = async (
	messageService: Pick<
		IMessageRepository,
		"hasPlacementOnTheWay" | "listWaitingCopies" | "listAllByMailbox"
	>,
	accountId: string,
	mailboxId: string,
): Promise<boolean> => {
	if (await messageService.hasPlacementOnTheWay(mailboxId)) return true;
	const copies = await messageService.listWaitingCopies(accountId);
	if (copies.length === 0) return false;
	const rows = await messageService.listAllByMailbox(mailboxId);
	const messageIds = rows.map(({ messageId }) => messageId);
	return sourcesOf(copies, messageIds).size > 0;
};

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
