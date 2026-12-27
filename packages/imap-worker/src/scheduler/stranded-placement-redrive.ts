import type { RemitClient } from "@remit/backend/client";
import type { AccountItem, MessageItem } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import { deriveCopyMessageIds } from "@remit/data-ports/id";
import { STRANDED_PLACEMENT_AFTER_MILLIS } from "@remit/data-ports/message-settlement";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
import {
	MailboxCursorState,
	MailboxSyncStatus,
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	awaitsOwnErase,
	isBeingErased,
	isCursorRebuildNeeded,
	lacksSource,
} from "@remit/mailbox-service";
import type {
	MessageCopyEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
} from "../events.js";
import { waitingChangeOf } from "../waiting-change.js";

export { STRANDED_PLACEMENT_AFTER_MILLIS };

type Unstamped<T> = Omit<T, "eventId" | "timestamp">;

export type StrandedPlacementEvent =
	| Unstamped<PlacementMovePushEvent>
	| Unstamped<MessageDeleteEvent>
	| Unstamped<MessageMoveEvent>
	| Unstamped<MessageCopyEvent>;

export interface StrandedPlacementRedriveDeps {
	client: Pick<
		RemitClient,
		| "mailbox"
		| "mailboxSpecialUse"
		| "message"
		| "placementMove"
		| "threadMessage"
	>;
	emit: (event: StrandedPlacementEvent) => Promise<void>;
	log: Logger;
}

const isStrandedCopy = (row: MessageItem): boolean =>
	lacksSource(row) && row.uid === 0;

/** An undo of a spam report by the release before, which cleared where its mail was. */
const lostItsSource = (row: MessageItem): boolean =>
	lacksSource(row) && row.uid > 0;

type CopyRedrive =
	| { kind: "redrive"; event: Unstamped<MessageCopyEvent> }
	| { kind: "unresolvable"; reason: string }
	| { kind: "wait" };

/**
 * The message a uid-0 copy was made from: the copy's own id derives from it,
 * and the copy carries its Date, so it is among the rows with that Date.
 */
const copyRedriveFor = async (
	client: StrandedPlacementRedriveDeps["client"],
	account: AccountItem,
	copy: MessageItem,
): Promise<CopyRedrive> => {
	const listing = await client.threadMessage.findByMessageId(
		account.accountConfigId,
		copy.messageId,
	);
	if (!listing) return { kind: "unresolvable", reason: "listing row missing" };
	const source = (
		await client.message.listIdentityCandidates(
			account.accountConfigId,
			account.accountId,
			[listing.sentDate],
			[],
		)
	).find((row) =>
		deriveCopyMessageIds(row.messageId, copy.mailboxId).includes(
			copy.messageId,
		),
	);
	if (!source) return { kind: "unresolvable", reason: "source row missing" };
	if (source.folderIsGone) {
		return { kind: "unresolvable", reason: "source folder gone" };
	}
	if (source.status === MessageStatus.deleted) {
		return { kind: "unresolvable", reason: "source row deleted" };
	}
	if (source.status !== MessageStatus.active) return { kind: "wait" };
	return {
		kind: "redrive",
		event: {
			type: "MESSAGE_COPY",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			accountId: account.accountId,
			sourceMessageId: source.messageId,
			newMessageId: copy.messageId,
			sourceMailboxId: source.mailboxId,
			destinationMailboxId: copy.mailboxId,
			uid: source.uid,
		},
	};
};

/** A copy with no source to copy from has nothing to bind and nothing to hide. */
const removeUnresolvableCopy = async (
	deps: StrandedPlacementRedriveDeps,
	account: AccountItem,
	row: MessageItem,
	reason: string,
	now: number,
): Promise<boolean> => {
	const removed = await deps.client.message.deleteIfPlacement(
		row.messageId,
		{
			status: MessageStatus.moving,
			mailboxId: row.mailboxId,
			uid: 0,
		},
		"MayReturn",
	);
	if (!removed) return false;
	deps.log.error(
		{
			alert: "stranded_copy_unresolvable",
			accountId: account.accountId,
			messageId: row.messageId,
			mailboxId: row.mailboxId,
			reason,
			untouchedForMs: now - row.updatedAt,
		},
		"A copy stranded at uid 0 has no source to copy from; the copy row was removed",
	);
	return true;
};

const eventFor = async (
	client: StrandedPlacementRedriveDeps["client"],
	account: AccountItem,
	row: MessageItem,
	trashMailboxId: string | undefined,
	uidValidity: number | undefined,
): Promise<StrandedPlacementEvent | undefined> => {
	const { accountId, accountConfigId } = account;
	const { messageId } = row;

	if (row.status === MessageStatus.deleting) {
		return {
			type: "MESSAGE_DELETE",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			accountId,
			messageId,
			mailboxId: row.mailboxId,
			uid: row.uid,
			operation: "permanent_delete",
			// A rebuild gives every row the uid of today or none, so the folder's
			// UIDVALIDITY of today is the one the row's uid belongs to. What Empty
			// Trash marked goes without one, and the worker gives it back.
			...(awaitsOwnErase(row) ? { uidValidity } : {}),
		};
	}
	if (
		typeof row.originalMailboxId !== "string" ||
		typeof row.originalUid !== "number"
	) {
		return undefined;
	}

	const change = await waitingChangeOf(client, row, trashMailboxId);
	if (change === MessageMutation.none) {
		return {
			type: "PLACEMENT_MOVE_PUSH",
			accountId,
			accountConfigId,
			messageId,
		};
	}
	if (change === MessageMutation.delete) {
		return {
			type: "MESSAGE_DELETE",
			schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
			accountId,
			messageId,
			mailboxId: row.originalMailboxId,
			uid: row.originalUid,
			operation: "move_to_trash",
			destinationMailboxId: row.mailboxId,
		};
	}
	return {
		type: "MESSAGE_MOVE",
		schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
		accountId,
		messageId,
		sourceMailboxId: row.originalMailboxId,
		destinationMailboxId: row.mailboxId,
		uid: row.originalUid,
	};
};

/**
 * Give up the undos that no longer say where their mail is. The rows go back
 * without a UID, and sync binds each to its mail by content.
 *
 * The mail is in Junk below the watermark, or it reached the folder of the row,
 * where a mail that could be a row in flight is served again. So Junk has to be
 * rebuilt. The rebuild is asked for first: a failure in between leaves the rows
 * waiting here rather than back in a folder that never lists their mail.
 */
const giveBackLostUndos = async (
	{ client, log }: StrandedPlacementRedriveDeps,
	accountId: string,
	rows: readonly MessageItem[],
	junkMailboxId: string | undefined,
): Promise<number> => {
	if (junkMailboxId !== undefined) {
		await client.mailbox.update(accountId, junkMailboxId, {
			cursorState: MailboxCursorState.cursor_invalid,
		});
	}
	let givenBack = 0;
	for (const row of rows) {
		const { messageId } = row;
		const mailboxId = junkMailboxId ?? row.mailboxId;
		const restored = await client.message.transitionPlacement(
			messageId,
			{ status: row.status, mailboxId: row.mailboxId, uid: row.uid },
			{
				mailboxId,
				uid: 0,
				status: MessageStatus.active,
				syncStatus: MessageSyncStatus.abandoned,
				abandonedMutation: MessageMutation.move,
				listedAt: { mailboxId, uid: 0 },
			},
		);
		if (!restored) continue;
		givenBack += 1;
		log.warn(
			{ metric: "stranded_undo_given_back", accountId, messageId, mailboxId },
			"An undo of a spam report did not say where its mail is; the row was given back for sync to bind",
		);
	}
	return givenBack;
};

/** The claim restarts the row's clock; a folder awaiting a cursor rebuild waits until it is normal. */
export const redriveStrandedPlacements = async (
	deps: StrandedPlacementRedriveDeps,
	account: AccountItem,
	now: number,
): Promise<number> => {
	const { client, emit, log } = deps;
	const { accountId } = account;

	const mailboxes = await client.mailbox.listAllByAccount(accountId);
	const paused = new Set(
		mailboxes
			.filter((mailbox) => isCursorRebuildNeeded(mailbox.cursorState))
			.map((mailbox) => mailbox.mailboxId),
	);
	const untouchedSince = now - STRANDED_PLACEMENT_AFTER_MILLIS;
	const untouched = await client.message.listStrandedPlacements(
		mailboxes.map((mailbox) => mailbox.mailboxId),
		untouchedSince,
	);
	// A copy into a folder that is gone holds its original until its job gives it up.
	const gone = await client.mailbox.findBySyncStatus(
		accountId,
		MailboxSyncStatus.gone,
	);
	const copiesIntoGone = (
		await client.message.listStrandedPlacements(
			gone.map((mailbox) => mailbox.mailboxId),
			untouchedSince,
		)
	).filter(isStrandedCopy);

	let redriven = 0;
	const lostUndos = untouched.filter(lostItsSource);
	if (lostUndos.length > 0) {
		const junk = await client.mailboxSpecialUse.findJunkMailbox(accountId);
		redriven += await giveBackLostUndos(
			deps,
			accountId,
			lostUndos,
			junk?.mailboxId,
		);
		if (junk) paused.add(junk.mailboxId);
	}

	const stranded = [...untouched, ...copiesIntoGone].filter(
		(row) =>
			!lostItsSource(row) &&
			!paused.has(row.mailboxId) &&
			!(row.originalMailboxId && paused.has(row.originalMailboxId)),
	);
	if (stranded.length === 0) return redriven;

	const trash = trashMailboxAt(
		await client.mailboxSpecialUse.resolveTrashRole(accountId),
		"resolved",
	);
	const trashMailboxId = trash.allowed ? trash.mailbox.mailboxId : undefined;

	for (const row of stranded) {
		const copy = isStrandedCopy(row)
			? await copyRedriveFor(client, account, row)
			: undefined;
		if (copy?.kind === "wait") continue;
		if (copy?.kind === "unresolvable") {
			if (await removeUnresolvableCopy(deps, account, row, copy.reason, now)) {
				redriven += 1;
			}
			continue;
		}
		const event =
			copy?.kind === "redrive"
				? copy.event
				: await eventFor(
						client,
						account,
						row,
						trashMailboxId,
						mailboxes.find(({ mailboxId }) => mailboxId === row.mailboxId)
							?.uidValidity,
					);
		if (!event) continue;

		// A copy's earlier COPY may have landed with its answer lost, so the
		// re-drive marks it `failed`: the copy handler then asks the destination
		// before it copies again. A row whose mail a job began to erase keeps that
		// claim, because only the server's answer ends it.
		const claimed = await client.message.transitionPlacement(
			row.messageId,
			{
				status: row.status,
				syncStatus: row.syncStatus,
				mailboxId: row.mailboxId,
				uid: row.uid,
			},
			{
				syncStatus: copy
					? MessageSyncStatus.failed
					: isBeingErased(row)
						? row.syncStatus
						: MessageSyncStatus.pending,
			},
		);
		if (!claimed) continue;

		await emit(event);
		redriven += 1;
		log.warn(
			{
				metric: "stranded_placement_redriven",
				accountId,
				messageId: row.messageId,
				event: event.type,
				syncStatus: row.syncStatus,
				untouchedForMs: now - row.updatedAt,
			},
			"A move or delete had no event left to settle it; re-driven",
		);
	}
	return redriven;
};
