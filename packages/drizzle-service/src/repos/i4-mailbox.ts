import type {
	CreateMailboxInput,
	CreateMailboxResult,
	IMailboxRepository,
	MailboxItem,
	MailboxSummary,
	MailboxTransition,
	MailboxTransitionWrite,
	ResultList,
	UpdateMailboxInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { base36uuid } from "@remit/data-ports/id";
import { MailboxCursorState, MailboxSyncStatus } from "@remit/domain-enums";
import {
	and,
	asc,
	eq,
	gt,
	gte,
	inArray,
	lt,
	ne,
	not,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import type { WriteBatch } from "../batch.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import { NotFoundError } from "../error.js";
import { resultList } from "../pagination.js";
import {
	mailboxAttributeTable,
	mailboxFlagTable,
	mailboxSpecialUseTable,
	mailboxTable,
} from "../schema/i4-mailbox.js";
import { mailboxLockTable } from "../schema/i4-mailbox-lock.js";
import { messagePlacementMoveTable } from "../schema/i4-message-placement-move.js";
import { messageTable } from "../schema/message-data.js";
import { syncWarningTable } from "../schema/sync-warning.js";
import { inList } from "./in-list.js";
import { type DrizzleMessageRepository, isLeaving } from "./message.js";
import { takeBackWhenRemoved } from "./removed-account.js";
import { isFolderHere } from "./still-there.js";

const generateMailboxId = () => base36uuid();

type DB = RepositoryDb;

/**
 * The folders under `path`. A flat namespace nests nothing: with no delimiter
 * the prefix is the folder's own path, which would match every sibling
 * starting with it. Lengths are SQL's, so a path is measured the way `substr`
 * cuts it, in characters rather than UTF-16 units.
 */
const descendantOf = (path: string, delimiter: string): SQL => {
	if (delimiter.length === 0) return sql`0`;
	const prefix = `${path}${delimiter}`;
	return sql`substr(${mailboxTable.fullPath}, 1, length(${prefix})) = ${prefix}`;
};

/**
 * A rename target only means something while a rename is outstanding or has
 * just failed, so the two states that cannot carry one drop it here rather than
 * relying on every caller to remember. That is what makes the invariant — a
 * non-null `pendingPath` only under `pending` or `failed` — hold by
 * construction: this is the only writer of either field, and `synced` with a
 * target on it is the seventh combination the design calls unreachable.
 */
const KEEPS_A_RENAME_TARGET: readonly MailboxItem["syncStatus"][] = [
	"pending",
	"failed",
];

const transitionSet = (
	to: MailboxItem["syncStatus"],
	write: MailboxTransitionWrite | undefined,
) => ({
	syncStatus: to,
	...(KEEPS_A_RENAME_TARGET.includes(to)
		? write?.pendingPath !== undefined
			? { pendingPath: write.pendingPath }
			: {}
		: { pendingPath: null }),
	syncFailureReason: to === "failed" ? (write?.syncFailureReason ?? "") : "",
});

/** While a change waits, this stays the moment it was asked for. */
const touchedAt = (now: number): SQL =>
	sql`CASE WHEN ${mailboxTable.syncStatus} IN ('pending', 'deleting') THEN ${mailboxTable.updatedAt} ELSE ${now} END`;

/** The columns that a write of these fields changes. */
const columnsOf = (
	input: UpdateMailboxInput,
): Partial<typeof mailboxTable.$inferInsert> => {
	const updates: Partial<typeof mailboxTable.$inferInsert> = {};

	if (input.namespaceType !== undefined)
		updates.namespaceType = input.namespaceType;
	if (input.namespacePrefix !== undefined)
		updates.namespacePrefix = input.namespacePrefix;
	if (input.hierarchyDelimiter !== undefined)
		updates.hierarchyDelimiter = input.hierarchyDelimiter;
	if (input.fullPath !== undefined) updates.fullPath = input.fullPath;
	if (input.uidValidity !== undefined) updates.uidValidity = input.uidValidity;
	if (input.uidNext !== undefined) updates.uidNext = input.uidNext;
	if (input.highestModseq !== undefined)
		updates.highestModseq = input.highestModseq;
	if (input.messageCount !== undefined)
		updates.messageCount = input.messageCount;
	if (input.unseenCount !== undefined) updates.unseenCount = input.unseenCount;
	if (input.deletedCount !== undefined)
		updates.deletedCount = input.deletedCount;
	if (input.totalSize !== undefined) updates.totalSize = input.totalSize;
	if (input.lastSyncUid !== undefined) updates.lastSyncUid = input.lastSyncUid;
	if (input.highWaterMarkUid !== undefined)
		updates.highWaterMarkUid = input.highWaterMarkUid;
	if (input.lastMessageSyncAt !== undefined)
		updates.lastMessageSyncAt = input.lastMessageSyncAt;
	if (input.initialSyncCompletedAt !== undefined)
		updates.initialSyncCompletedAt = input.initialSyncCompletedAt;
	if (input.parentMailboxId !== undefined)
		updates.parentMailboxId = input.parentMailboxId;
	if (input.cursorState !== undefined) updates.cursorState = input.cursorState;
	if (input.specialUse !== undefined) updates.specialUse = input.specialUse;
	if (input.statusRefused !== undefined)
		updates.statusRefused = input.statusRefused;
	return updates;
};

export function rowToMailbox(
	row: typeof mailboxTable.$inferSelect,
): MailboxItem {
	return {
		mailboxId: row.mailboxId,
		accountId: row.accountId,
		namespaceType: row.namespaceType as MailboxItem["namespaceType"],
		namespacePrefix: row.namespacePrefix,
		hierarchyDelimiter: row.hierarchyDelimiter,
		fullPath: row.fullPath,
		uidValidity: row.uidValidity,
		uidNext: row.uidNext,
		highestModseq: row.highestModseq,
		messageCount: row.messageCount,
		unseenCount: row.unseenCount,
		deletedCount: row.deletedCount,
		totalSize: row.totalSize,
		lastSyncUid: row.lastSyncUid,
		highWaterMarkUid: row.highWaterMarkUid,
		lastMessageSyncAt: row.lastMessageSyncAt,
		initialSyncCompletedAt: row.initialSyncCompletedAt ?? undefined,
		parentMailboxId: row.parentMailboxId,
		syncStatus: row.syncStatus as MailboxItem["syncStatus"],
		...(row.pendingPath !== null ? { pendingPath: row.pendingPath } : {}),
		syncFailureReason: row.syncFailureReason,
		statusRefused: row.statusRefused,
		cursorState: (row.cursorState as MailboxItem["cursorState"]) ?? undefined,
		specialUse: (row.specialUse as MailboxItem["specialUse"]) ?? undefined,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export class MailboxRepo implements IMailboxRepository {
	private readonly db: DB;
	private readonly batch: WriteBatch;

	constructor(
		store: SqliteStore<Record<string, unknown>>,
		private app: DB,
		private messages: Pick<DrizzleMessageRepository, "deleteMany">,
	) {
		this.db = store.db;
		this.batch = store.batch;
	}

	async create(input: CreateMailboxInput): Promise<CreateMailboxResult> {
		const now = Date.now();
		const [row] = await this.db
			.insert(mailboxTable)
			.values({
				mailboxId: generateMailboxId(),
				accountId: input.accountId,
				namespaceType: input.namespaceType ?? "personal",
				namespacePrefix: input.namespacePrefix,
				hierarchyDelimiter: input.hierarchyDelimiter,
				fullPath: input.fullPath,
				uidValidity: input.uidValidity,
				uidNext: input.uidNext,
				highestModseq: input.highestModseq,
				messageCount: input.messageCount,
				unseenCount: input.unseenCount,
				deletedCount: input.deletedCount,
				totalSize: input.totalSize,
				lastSyncUid: input.lastSyncUid,
				highWaterMarkUid: input.highWaterMarkUid,
				lastMessageSyncAt: input.lastMessageSyncAt,
				initialSyncCompletedAt: input.initialSyncCompletedAt,
				parentMailboxId: input.parentMailboxId ?? "",
				// Total per D1: an insert that names no state is a folder the
				// server just told us about, and a folder the server told us
				// about is confirmed.
				syncStatus: input.syncStatus ?? "synced",
				cursorState: input.cursorState ?? MailboxCursorState.normal,
				statusRefused: input.statusRefused,
				specialUse: input.specialUse ?? null,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoNothing({
				target: [mailboxTable.accountId, mailboxTable.fullPath],
			})
			.returning();
		if (!row) return { outcome: "PathTaken" };
		const { accountId, mailboxId } = row;
		await takeBackWhenRemoved(this.app, accountId, () =>
			this.deleteMailboxWithMail(accountId, mailboxId),
		);
		return { outcome: "Created", mailbox: rowToMailbox(row) };
	}

	async get(accountId: string, mailboxId: string): Promise<MailboxItem>;
	async get(accountId: string, mailboxIds: string[]): Promise<MailboxItem[]>;
	async get(
		accountId: string,
		mailboxId: string | string[],
	): Promise<MailboxItem | MailboxItem[]> {
		if (Array.isArray(mailboxId)) {
			if (mailboxId.length === 0) return [];
			const rows = await this.db
				.select()
				.from(mailboxTable)
				.where(
					and(
						// The unary plus leaves `mailbox_id` as the only column SQLite can
						// use an index on. Without it every folder of the account is read.
						sql`+${mailboxTable.accountId} = ${accountId}`,
						inList(mailboxTable.mailboxId, mailboxId),
						isFolderHere,
					),
				);
			return rows.map(rowToMailbox);
		}
		const [row] = await this.db
			.select()
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.mailboxId, mailboxId),
					isFolderHere,
				),
			);
		if (!row) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);
		return rowToMailbox(row);
	}

	async update(
		accountId: string,
		mailboxId: string,
		input: UpdateMailboxInput,
		remove?: (keyof UpdateMailboxInput)[],
	): Promise<MailboxItem> {
		const updates = columnsOf(input);
		if (remove) {
			for (const field of remove) {
				if (field === "specialUse") updates.specialUse = null;
			}
		}

		const [row] = await this.db
			.update(mailboxTable)
			.set({ ...updates, updatedAt: touchedAt(Date.now()) })
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.mailboxId, mailboxId),
					isFolderHere,
				),
			)
			.returning();
		if (!row) throw new NotFoundError(`Mailbox not found: ${mailboxId}`);
		return rowToMailbox(row);
	}

	async stampUnchanged(seen: MailboxItem, at: number): Promise<void> {
		await this.db
			.update(mailboxTable)
			.set({
				lastMessageSyncAt: at,
				initialSyncCompletedAt: at,
				updatedAt: touchedAt(Date.now()),
			})
			.where(
				and(
					eq(mailboxTable.accountId, seen.accountId),
					eq(mailboxTable.mailboxId, seen.mailboxId),
					eq(mailboxTable.fullPath, seen.fullPath),
					eq(mailboxTable.cursorState, seen.cursorState),
					eq(mailboxTable.lastMessageSyncAt, seen.lastMessageSyncAt),
				),
			);
	}

	async savePosition(
		seen: MailboxItem,
		input: UpdateMailboxInput,
	): Promise<boolean> {
		const saved = await this.db
			.update(mailboxTable)
			.set({ ...columnsOf(input), updatedAt: touchedAt(Date.now()) })
			.where(
				and(
					eq(mailboxTable.accountId, seen.accountId),
					eq(mailboxTable.mailboxId, seen.mailboxId),
					or(
						eq(mailboxTable.lastMessageSyncAt, seen.lastMessageSyncAt),
						// What `stampUnchanged` leaves, and it moves no position.
						eq(
							mailboxTable.lastMessageSyncAt,
							mailboxTable.initialSyncCompletedAt,
						),
					),
					isFolderHere,
				),
			)
			.returning({ mailboxId: mailboxTable.mailboxId });
		return saved.length > 0;
	}

	async readAgain(
		accountId: string,
		from: "NewestDown" | "News",
	): Promise<void> {
		const { highWaterMarkUid } = mailboxTable;
		await this.db
			.update(mailboxTable)
			.set({
				uidNext: 1,
				lastMessageSyncAt: Date.now(),
				...(from === "NewestDown"
					? {
							// A folder that was never read has no newest mail to start at.
							lastSyncUid: sql`CASE WHEN ${highWaterMarkUid} = 0 THEN 0 ELSE ${highWaterMarkUid} + 1 END`,
							highestModseq: "0",
						}
					: {}),
			})
			.where(and(eq(mailboxTable.accountId, accountId), isFolderHere));
	}

	async stampCounted(
		accountId: string,
		mailboxIds: readonly string[],
		at: number,
	): Promise<void> {
		await this.db
			.update(mailboxTable)
			.set({ initialSyncCompletedAt: at })
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					inList(mailboxTable.mailboxId, mailboxIds),
					gt(mailboxTable.initialSyncCompletedAt, 0),
					gte(
						mailboxTable.initialSyncCompletedAt,
						mailboxTable.lastMessageSyncAt,
					),
					lt(mailboxTable.initialSyncCompletedAt, at),
				),
			);
	}

	async markCursorInvalid(
		accountId: string,
		mailboxId: string,
		comparedUidValidity: number,
	): Promise<void> {
		await this.db
			.update(mailboxTable)
			.set({
				cursorState: MailboxCursorState.cursor_invalid,
				updatedAt: touchedAt(Date.now()),
			})
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.mailboxId, mailboxId),
					eq(mailboxTable.uidValidity, comparedUidValidity),
					eq(mailboxTable.cursorState, MailboxCursorState.normal),
				),
			);
	}

	async transition(
		accountId: string,
		mailboxId: string,
		{ from, to, set }: MailboxTransition,
	): Promise<MailboxItem | null> {
		const [row] = await this.db
			.update(mailboxTable)
			.set({ ...transitionSet(to, set), updatedAt: Date.now() })
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.mailboxId, mailboxId),
					inArray(mailboxTable.syncStatus, [...from]),
				),
			)
			.returning();
		return row ? rowToMailbox(row) : null;
	}

	async settleAt(folder: MailboxItem, path: string): Promise<boolean> {
		const { accountId, mailboxId, fullPath, hierarchyDelimiter } = folder;
		const ofAccount = eq(mailboxTable.accountId, accountId);
		// By path, because its job and a folder sync can both settle one rename. The
		// second one then finds the folder at the new path and changes nothing.
		const branch = or(
			eq(mailboxTable.fullPath, fullPath),
			descendantOf(fullPath, hierarchyDelimiter),
		) as SQL;
		const [taken] = await this.db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(
				and(
					ofAccount,
					not(branch),
					or(
						eq(mailboxTable.fullPath, path),
						descendantOf(path, hierarchyDelimiter),
					),
				),
			)
			.limit(1);
		if (taken) return false;
		await this.batch([
			this.db
				.update(mailboxTable)
				.set({
					// Lengths are SQL's, counted the way `substr` counts.
					fullPath: sql`${path} || substr(${mailboxTable.fullPath}, length(${fullPath}) + 1)`,
				})
				.where(and(ofAccount, branch)),
			this.db
				.update(mailboxTable)
				.set({
					...transitionSet(MailboxSyncStatus.synced, undefined),
					updatedAt: Date.now(),
				})
				.where(and(ofAccount, eq(mailboxTable.mailboxId, mailboxId))),
		]);
		return true;
	}

	async resolveAccountId(mailboxId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ accountId: mailboxTable.accountId })
			.from(mailboxTable)
			.where(and(eq(mailboxTable.mailboxId, mailboxId), isFolderHere));
		return row?.accountId ?? null;
	}

	async delete(accountId: string, mailboxId: string): Promise<void> {
		await this.deleteMany(accountId, [mailboxId]);
	}

	async deleteMany(accountId: string, mailboxIds: string[]): Promise<void> {
		if (mailboxIds.length === 0) return;
		const ofFolders = and(
			eq(mailboxTable.accountId, accountId),
			inList(mailboxTable.mailboxId, mailboxIds),
		);
		await this.batch([
			...this.deleteBelongings(ofFolders),
			this.db
				.delete(mailboxLockTable)
				.where(inArray(mailboxLockTable.mailboxId, this.idsOf(ofFolders))),
			this.db.delete(mailboxTable).where(ofFolders),
		]);
	}

	async deleteOnceEmpty({
		accountId,
		mailboxId,
		fullPath,
	}: Pick<MailboxItem, "accountId" | "mailboxId" | "fullPath">): Promise<void> {
		// A rename or delete can have been recorded, or be over, since the caller read it.
		const asRead = and(
			eq(mailboxTable.accountId, accountId),
			eq(mailboxTable.mailboxId, mailboxId),
			eq(mailboxTable.fullPath, fullPath),
			notInArray(mailboxTable.syncStatus, [
				MailboxSyncStatus.pending,
				MailboxSyncStatus.deleting,
				MailboxSyncStatus.gone,
			]),
		);
		const hidden = and(
			eq(mailboxTable.accountId, accountId),
			eq(mailboxTable.mailboxId, mailboxId),
			eq(mailboxTable.syncStatus, MailboxSyncStatus.gone),
		);
		await this.batch([
			...this.deleteBelongings(asRead),
			// The id stands in for the path, which a new folder may take.
			this.db
				.update(mailboxTable)
				.set({
					...transitionSet(MailboxSyncStatus.gone, undefined),
					fullPath: mailboxId,
					specialUse: null,
					updatedAt: Date.now(),
				})
				.where(asRead),
		]);
		const inHidden = inArray(messageTable.mailboxId, this.idsOf(hidden));
		// Every folder sync asks this, so it stops at the first mail.
		const [mail] = await this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(and(ne(messageTable.status, "deleted"), inHidden))
			.limit(1);
		if (mail) return;
		const givenUp = await this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(and(eq(messageTable.status, "deleted"), inHidden));
		await this.messages.deleteMany(
			givenUp.map(({ messageId }) => messageId),
			"MayReturn",
		);
		// One OR over both halves reads every message; each half has an index.
		const isEmpty = [
			eq(messageTable.mailboxId, mailboxId),
			isLeaving(mailboxId),
		].map((mail) =>
			notExists(
				this.db
					.select({ messageId: messageTable.messageId })
					.from(messageTable)
					.where(mail),
			),
		);
		const emptied = and(hidden, ...isEmpty);
		await this.batch([
			this.db
				.delete(mailboxLockTable)
				.where(inArray(mailboxLockTable.mailboxId, this.idsOf(emptied))),
			this.db.delete(mailboxTable).where(emptied),
		]);
	}

	private idsOf(ofFolders: SQL | undefined) {
		return this.db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(ofFolders);
	}

	/** What goes with these folders, whether their rows go or wait for their mail. */
	private deleteBelongings(ofFolders: SQL | undefined) {
		return [
			mailboxSpecialUseTable,
			mailboxAttributeTable,
			mailboxFlagTable,
			syncWarningTable,
		].map((table) =>
			this.db
				.delete(table)
				.where(inArray(table.mailboxId, this.idsOf(ofFolders))),
		);
	}

	async listByAccount(
		accountId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<MailboxItem>> {
		const limit = options?.limit ?? 100;
		const cursor = options?.continuationToken
			? decodeToken(options.continuationToken)
			: undefined;
		const after = cursor
			? {
					createdAt: cursor.createdAt as number,
					mailboxId: cursor.mailboxId as string,
				}
			: undefined;

		const rows = await this.db
			.select()
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					isFolderHere,
					after
						? or(
								gt(mailboxTable.createdAt, after.createdAt),
								and(
									eq(mailboxTable.createdAt, after.createdAt),
									gt(mailboxTable.mailboxId, after.mailboxId),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(mailboxTable.createdAt), asc(mailboxTable.mailboxId))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(rowToMailbox);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? { createdAt: lastItem.createdAt, mailboxId: lastItem.mailboxId }
				: undefined,
		);
	}

	async listAllByAccount(accountId: string): Promise<MailboxItem[]> {
		const rows = await this.db
			.select()
			.from(mailboxTable)
			.where(and(eq(mailboxTable.accountId, accountId), isFolderHere));
		return rows.map(rowToMailbox);
	}

	async listSummariesByAccounts(
		accountIds: readonly string[],
	): Promise<MailboxSummary[]> {
		const rows = await this.db
			.select({
				mailboxId: mailboxTable.mailboxId,
				accountId: mailboxTable.accountId,
				fullPath: mailboxTable.fullPath,
				specialUse: mailboxTable.specialUse,
				syncStatus: mailboxTable.syncStatus,
			})
			.from(mailboxTable)
			.where(and(inList(mailboxTable.accountId, accountIds), isFolderHere));
		return rows.map((row) => ({
			...row,
			syncStatus: row.syncStatus as MailboxItem["syncStatus"],
			specialUse: (row.specialUse as MailboxItem["specialUse"]) ?? undefined,
		}));
	}

	/**
	 * One read of the account the page starts in and one of the accounts after
	 * it. The index holds both in page order, so SQLite merges them and stops at
	 * the limit. A row comparison `(account_id, full_path) > (…)` over every
	 * account would read each folder before the page again.
	 */
	async listInPathOrder(
		accountIds: readonly string[],
		{
			after,
			limit,
		}: { after?: { accountId: string; fullPath: string }; limit: number },
	): Promise<MailboxItem[]> {
		const [first, ...later] = accountIds
			.filter((accountId) => !after || accountId >= after.accountId)
			.sort();
		if (first === undefined) return [];
		const path = first === after?.accountId ? after.fullPath : "";
		const rows = await unionAll(
			this.db
				.select()
				.from(mailboxTable)
				.where(
					and(
						eq(mailboxTable.accountId, first),
						gt(mailboxTable.fullPath, path),
						isFolderHere,
					),
				),
			this.db
				.select()
				.from(mailboxTable)
				.where(and(inList(mailboxTable.accountId, later), isFolderHere)),
		)
			.orderBy(asc(mailboxTable.accountId), asc(mailboxTable.fullPath))
			.limit(limit);
		return rows.map(rowToMailbox);
	}

	async findByPath(
		accountId: string,
		fullPath: string,
	): Promise<MailboxItem | null> {
		const [row] = await this.db
			.select()
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.fullPath, fullPath),
					isFolderHere,
				),
			);
		return row ? rowToMailbox(row) : null;
	}

	async getOrCreateByPath(
		accountId: string,
		fullPath: string,
		defaults: Omit<CreateMailboxInput, "accountId" | "fullPath">,
	): Promise<MailboxItem> {
		const existing = await this.findByPath(accountId, fullPath);
		if (existing) return existing;
		const created = await this.create({ accountId, fullPath, ...defaults });
		if (created.outcome === "Created") return created.mailbox;
		const winner = await this.findByPath(accountId, fullPath);
		if (!winner) {
			throw new NotFoundError(`Mailbox not found at path: ${fullPath}`);
		}
		return winner;
	}

	async findByPathPrefix(
		accountId: string,
		pathPrefix: string,
		delimiter = "/",
	): Promise<MailboxItem[]> {
		const rows = await this.db
			.select()
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					descendantOf(pathPrefix, delimiter),
					isFolderHere,
				),
			);
		return rows.map(rowToMailbox);
	}

	async findBySyncStatus(
		accountId: string,
		syncStatus: NonNullable<MailboxItem["syncStatus"]>,
	): Promise<MailboxItem[]> {
		const rows = await this.db
			.select()
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.syncStatus, syncStatus),
				),
			);
		return rows.map(rowToMailbox);
	}

	async deleteMailboxWithMail(
		accountId: string,
		mailboxId: string,
	): Promise<void> {
		// Tenant scope, and the re-entry guard in the same read: a redelivery that
		// arrives after the final commit finds no row and has nothing left to do,
		// exactly as `delete` no-ops. Every removal below keys on `mailboxId`
		// alone, so this is what stops a foreign accountId reaching them.
		const [owned] = await this.db
			.select({ mailboxId: mailboxTable.mailboxId })
			.from(mailboxTable)
			.where(
				and(
					eq(mailboxTable.accountId, accountId),
					eq(mailboxTable.mailboxId, mailboxId),
				),
			);
		if (!owned) return;

		// Ordered, batched and resumable rather than one transaction. The
		// caller keeps the row `deleting` until the last commit, so an interrupted
		// run re-enters here and continues against whatever is left.
		const rows = await this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(eq(messageTable.mailboxId, mailboxId));
		await this.messages.deleteMany(
			rows.map(({ messageId }) => messageId),
			"MayReturn",
		);

		await this.db
			.delete(messagePlacementMoveTable)
			.where(
				or(
					eq(messagePlacementMoveTable.sourceMailboxId, mailboxId),
					eq(messagePlacementMoveTable.destinationMailboxId, mailboxId),
				),
			);

		// `filter` also carries a mailboxId and is deliberately not in that list:
		// the request refuses the delete while any filter or role appointment is bound, so
		// there is nothing to unbind, and deleting a user's filters as a side
		// effect of a folder delete is the outcome the design rules out.

		await this.delete(accountId, mailboxId);
	}
}
