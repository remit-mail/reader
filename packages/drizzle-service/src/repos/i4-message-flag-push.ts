import type {
	FlagChange,
	MessageFlagPushItem,
	PutMessageFlagPushInput,
} from "@remit/data-ports";
import { and, eq, getColumns, lt, ne, or } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { messageFlagPushTable } from "../schema/i4-message-flag-push.js";
import { messageTable } from "../schema/message-data.js";
import { inList } from "./in-list.js";
import { insertWhere } from "./sighted-mail.js";
import { messageExists } from "./still-there.js";

type DB = RepositoryDb;

export type { MessageFlagPushItem, PutMessageFlagPushInput };
export type FlagPushOperation = MessageFlagPushItem["operation"];
export type MessageFlagPushState = MessageFlagPushItem["state"];

const DEFAULT_STATE: MessageFlagPushState = "pending";

const isStill = ({ messageId, flagName, operation, createdAt }: FlagChange) =>
	and(
		eq(messageFlagPushTable.messageId, messageId),
		eq(messageFlagPushTable.flagName, flagName),
		eq(messageFlagPushTable.operation, operation),
		eq(messageFlagPushTable.createdAt, createdAt),
	);

function rowToItem(
	row: typeof messageFlagPushTable.$inferSelect,
): MessageFlagPushItem {
	return {
		messageId: row.messageId,
		flagName: row.flagName,
		accountId: row.accountId,
		accountConfigId: row.accountConfigId,
		mailboxId: row.mailboxId,
		operation: row.operation,
		state: row.state,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/**
 * Relational counterpart to `MessageFlagPushService` (remit-electrodb-service).
 * Same public shape (`put`/`find`/`markTried`/`delete`/`listByAccountId`/
 * `listUnqueuedByAccountId`) so both backends satisfy the same structural contract
 * for read-time unseenCount prediction (issue #1273, epic #1281 invariant 4)
 * and the account-worker cascade delete.
 *
 * Keyed by (`messageId`, `flagName`) — a message can carry an independent
 * pending read-state marker and pending star marker at once (epic FAQ: "a
 * flag flip replaces a pending flag flip", scoped per field).
 */
export class MessageFlagPushRepo {
	constructor(private db: DB) {}

	put = async (
		input: PutMessageFlagPushInput,
	): Promise<MessageFlagPushItem> => {
		const now = Date.now();
		// A fresh put ALWAYS resets state to `pending` AND createdAt to now — a
		// new flip decision starts a genuinely new lifecycle regardless of
		// whatever state (or age) the row it replaces was in. The conflict path
		// must reset createdAt explicitly: onConflictDoUpdate only touches the
		// columns named in `set`, so an omission here would let a replacing put
		// silently inherit the original row's createdAt.
		const [row] = await insertWhere(
			this.db,
			messageFlagPushTable,
			[{ ...input, state: DEFAULT_STATE, createdAt: now, updatedAt: now }],
			messageExists(this.db, input.messageId),
		)
			.onConflictDoUpdate({
				target: [messageFlagPushTable.messageId, messageFlagPushTable.flagName],
				set: {
					accountId: input.accountId,
					accountConfigId: input.accountConfigId,
					mailboxId: input.mailboxId,
					operation: input.operation,
					state: DEFAULT_STATE,
					createdAt: now,
					updatedAt: now,
				},
			})
			.returning();
		if (!row) {
			throw new NotFoundError(`Message not found: ${input.messageId}`);
		}
		return rowToItem(row);
	};

	find = async (
		messageId: string,
		flagName: string,
	): Promise<MessageFlagPushItem | null> => {
		const [row] = await this.db
			.select()
			.from(messageFlagPushTable)
			.where(
				and(
					eq(messageFlagPushTable.messageId, messageId),
					eq(messageFlagPushTable.flagName, flagName),
				),
			);
		return row ? rowToItem(row) : null;
	};

	markTried = async (change: FlagChange): Promise<void> => {
		await this.db
			.update(messageFlagPushTable)
			.set({ state: "processing", updatedAt: Date.now() })
			.where(
				and(isStill(change), ne(messageFlagPushTable.state, "processing")),
			);
	};

	markUntried = async (change: FlagChange): Promise<void> => {
		await this.db
			.update(messageFlagPushTable)
			.set({ state: "pending", updatedAt: Date.now() })
			.where(isStill(change));
	};

	markWoken = async (marker: MessageFlagPushItem): Promise<void> => {
		await this.db
			.update(messageFlagPushTable)
			.set({ state: "queued", updatedAt: Date.now() })
			.where(
				and(
					isStill(marker),
					eq(messageFlagPushTable.state, "pending"),
					eq(messageFlagPushTable.updatedAt, marker.updatedAt),
				),
			);
	};

	delete = async (change: FlagChange): Promise<void> => {
		await this.db.delete(messageFlagPushTable).where(isStill(change));
	};

	listByAccountId = (accountId: string): Promise<MessageFlagPushItem[]> =>
		this.listByAccountIds([accountId]);

	/**
	 * Only the markers whose mail still exists. A marker can outlive its mail, and
	 * then it changes no folder's count.
	 */
	listByAccountIds = async (
		accountIds: readonly string[],
	): Promise<MessageFlagPushItem[]> => {
		const rows = await this.db
			.select(getColumns(messageFlagPushTable))
			.from(messageFlagPushTable)
			.innerJoin(
				messageTable,
				eq(messageTable.messageId, messageFlagPushTable.messageId),
			)
			.where(inList(messageFlagPushTable.accountId, accountIds));
		return rows.map(rowToItem);
	};

	listUnqueuedByAccountId = async (
		accountId: string,
		queuedBefore: number,
	): Promise<MessageFlagPushItem[]> => {
		const rows = await this.db
			.select()
			.from(messageFlagPushTable)
			.where(
				and(
					eq(messageFlagPushTable.accountId, accountId),
					or(
						ne(messageFlagPushTable.state, "queued"),
						lt(messageFlagPushTable.createdAt, queuedBefore),
					),
				),
			);
		return rows.map(rowToItem);
	};
}
