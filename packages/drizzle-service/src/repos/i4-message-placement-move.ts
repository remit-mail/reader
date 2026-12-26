import type {
	MessagePlacementMoveItem,
	PutMessagePlacementMoveInput,
} from "@remit/data-ports";
import { and, eq, getColumns } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { messagePlacementMoveTable } from "../schema/i4-message-placement-move.js";
import { messageTable } from "../schema/message-data.js";
import { inList } from "./in-list.js";

type DB = RepositoryDb;

export type { MessagePlacementMoveItem, PutMessagePlacementMoveInput };
export type MessagePlacementMoveState = MessagePlacementMoveItem["state"];

const DEFAULT_STATE: MessagePlacementMoveState = "pending";

function rowToItem(
	row: typeof messagePlacementMoveTable.$inferSelect,
): MessagePlacementMoveItem {
	return {
		messageId: row.messageId,
		accountId: row.accountId,
		accountConfigId: row.accountConfigId,
		sourceMailboxId: row.sourceMailboxId,
		destinationMailboxId: row.destinationMailboxId,
		state: row.state,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/**
 * Relational counterpart to `MessagePlacementMoveService`
 * (remit-electrodb-service).
 * Same public shape (`put`/`find`/`delete`/`listByAccountId`) so both backends
 * satisfy the same structural contract for read-time count prediction
 * (`mailbox.ts`'s `loadPendingMoves`, epic #1281 invariant 4).
 *
 * `messageId` is the marker's primary key — always our internal message id,
 * NEVER a fresh generated one. The generated `messagePlacementMoveTable`
 * schema defaults `messageId` via `$defaultFn` (matching every other
 * @key-scalar column the emitter sees) — that default must never fire here,
 * so every insert below supplies `messageId` explicitly.
 */
export class MessagePlacementMoveRepo {
	constructor(private db: DB) {}

	put = async (
		input: PutMessagePlacementMoveInput,
	): Promise<MessagePlacementMoveItem> => {
		const now = Date.now();
		// A fresh put ALWAYS resets state to `pending` (the field's default) —
		// a new placement decision starts a new lifecycle regardless of
		// whatever state the row it replaces was in.
		const [row] = await this.db
			.insert(messagePlacementMoveTable)
			.values({
				...input,
				state: DEFAULT_STATE,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: messagePlacementMoveTable.messageId,
				set: {
					accountId: input.accountId,
					accountConfigId: input.accountConfigId,
					sourceMailboxId: input.sourceMailboxId,
					destinationMailboxId: input.destinationMailboxId,
					state: DEFAULT_STATE,
					updatedAt: now,
				},
			})
			.returning();
		if (!row) {
			throw new Error(
				`Failed to upsert MessagePlacementMove: ${input.messageId}`,
			);
		}
		return rowToItem(row);
	};

	find = async (
		messageId: string,
	): Promise<MessagePlacementMoveItem | null> => {
		const [row] = await this.db
			.select()
			.from(messagePlacementMoveTable)
			.where(eq(messagePlacementMoveTable.messageId, messageId));
		return row ? rowToItem(row) : null;
	};

	/**
	 * Advance the marker's state engine. Never touches any other field — a
	 * state transition is not a new decision, so the mailbox ids must not
	 * change here (a genuinely new decision goes through `put`, which fully
	 * replaces the row).
	 */
	updateState = async (
		messageId: string,
		state: MessagePlacementMoveState,
	): Promise<MessagePlacementMoveItem> => {
		const [row] = await this.db
			.update(messagePlacementMoveTable)
			.set({ state, updatedAt: Date.now() })
			.where(eq(messagePlacementMoveTable.messageId, messageId))
			.returning();
		if (!row) {
			throw new Error(
				`Cannot update state on a MessagePlacementMove that does not exist: ${messageId}`,
			);
		}
		return rowToItem(row);
	};

	markQueued = async (marker: MessagePlacementMoveItem): Promise<void> => {
		await this.db
			.update(messagePlacementMoveTable)
			.set({ state: "queued", updatedAt: Date.now() })
			.where(
				and(
					eq(messagePlacementMoveTable.messageId, marker.messageId),
					eq(
						messagePlacementMoveTable.destinationMailboxId,
						marker.destinationMailboxId,
					),
					eq(messagePlacementMoveTable.state, "pending"),
					eq(messagePlacementMoveTable.updatedAt, marker.updatedAt),
				),
			);
	};

	delete = async (messageId: string): Promise<void> => {
		await this.db
			.delete(messagePlacementMoveTable)
			.where(eq(messagePlacementMoveTable.messageId, messageId));
	};

	listByAccountId = (accountId: string): Promise<MessagePlacementMoveItem[]> =>
		this.listByAccountIds([accountId]);

	/**
	 * Only the markers whose mail still exists. A marker can outlive its mail, and
	 * then it changes no folder's count.
	 */
	listByAccountIds = async (
		accountIds: readonly string[],
	): Promise<MessagePlacementMoveItem[]> => {
		const rows = await this.db
			.select(getColumns(messagePlacementMoveTable))
			.from(messagePlacementMoveTable)
			.innerJoin(
				messageTable,
				eq(messageTable.messageId, messagePlacementMoveTable.messageId),
			)
			.where(inList(messagePlacementMoveTable.accountId, accountIds));
		return rows.map(rowToItem);
	};
}
