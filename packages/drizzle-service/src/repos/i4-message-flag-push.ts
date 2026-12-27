import type {
	FlagChange,
	MessageFlagPushItem,
	PutMessageFlagPushInput,
} from "@remit/data-ports";
import { and, eq, getColumns } from "drizzle-orm";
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

/** At most one waiting change per flag of a mail: a later one takes the place of the first. */
export class MessageFlagPushRepo {
	constructor(private db: DB) {}

	put = async (
		input: PutMessageFlagPushInput,
	): Promise<MessageFlagPushItem> => {
		const now = Date.now();
		// A change that takes the place of another starts anew.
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
}
