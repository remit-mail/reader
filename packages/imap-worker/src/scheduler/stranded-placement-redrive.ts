import type { RemitClient } from "@remit/backend/client";
import type { AccountItem, MessageItem } from "@remit/data-ports";
import { trashMailboxAt } from "@remit/data-ports/folder-role";
import { STRANDED_PLACEMENT_AFTER_MILLIS } from "@remit/data-ports/message-settlement";
import {
	CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
	PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
} from "@remit/data-ports/mutation-events";
import {
	MessageMutation,
	MessageStatus,
	MessageSyncStatus,
} from "@remit/domain-enums";
import type { Logger } from "@remit/logger";
import {
	awaitsOwnErase,
	isBeingErased,
	isCursorRebuildNeeded,
	isEmptiedLater,
} from "@remit/mailbox-service";
import type {
	EmptyTrashEvent,
	MessageDeleteEvent,
	MessageMoveEvent,
	PlacementMovePushEvent,
	TriedBefore,
} from "../events.js";
import { waitingChangeOf } from "../waiting-change.js";

export { STRANDED_PLACEMENT_AFTER_MILLIS };

type Unstamped<T> = Omit<T, "eventId" | "timestamp">;

type LostEvent =
	| Unstamped<PlacementMovePushEvent>
	| Unstamped<MessageDeleteEvent>
	| Unstamped<MessageMoveEvent>
	| Unstamped<EmptyTrashEvent>;

export type StrandedPlacementEvent = LostEvent & TriedBefore;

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

const eventFor = async (
	client: StrandedPlacementRedriveDeps["client"],
	account: AccountItem,
	row: MessageItem,
	trashMailboxId: string | undefined,
	uidValidity: number | undefined,
): Promise<LostEvent | undefined> => {
	const { accountId, accountConfigId } = account;
	const { messageId } = row;

	if (isEmptiedLater(row) && uidValidity !== undefined) {
		// Mail that came to Trash since the press is not marked, and stays.
		return {
			type: "EMPTY_TRASH",
			schemaVersion: CONFIRMED_EMPTY_TRASH_SCHEMA_VERSION,
			accountId,
			trashMailboxId: row.mailboxId,
			trashUidValidity: uidValidity,
		};
	}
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
	const stranded = untouched.filter(
		(row) =>
			!paused.has(row.mailboxId) &&
			!(row.originalMailboxId && paused.has(row.originalMailboxId)),
	);
	if (stranded.length === 0) return 0;

	const trash = trashMailboxAt(
		await client.mailboxSpecialUse.resolveTrashRole(accountId),
		"resolved",
	);
	const trashMailboxId = trash.allowed ? trash.mailbox.mailboxId : undefined;

	let redriven = 0;
	const emptyTrash = new Map<string, LostEvent>();
	for (const row of stranded) {
		const event = await eventFor(
			client,
			account,
			row,
			trashMailboxId,
			mailboxes.find(({ mailboxId }) => mailboxId === row.mailboxId)
				?.uidValidity,
		);
		if (!event) continue;

		// A row whose mail a job began to erase keeps that claim, because only the
		// server's answer ends it.
		const claimed = await client.message.transitionPlacement(
			row.messageId,
			{
				status: row.status,
				syncStatus: row.syncStatus,
				mailboxId: row.mailboxId,
				uid: row.uid,
			},
			{
				syncStatus: isBeingErased(row)
					? row.syncStatus
					: MessageSyncStatus.pending,
			},
		);
		if (!claimed) continue;

		// One Empty Trash is for all the rows it marked.
		if (event.type === "EMPTY_TRASH") {
			emptyTrash.set(event.trashMailboxId, event);
		} else {
			await emit({ ...event, triedBefore: true });
		}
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
	// Last, because it can be refused again and mark its rows while the loop writes them.
	for (const event of emptyTrash.values()) {
		await emit({ ...event, triedBefore: true });
	}
	return redriven;
};
