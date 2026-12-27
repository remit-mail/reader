import type {
	ISyncWarningRepository,
	SurfacedSyncWarnings,
	SyncWarningItem,
	SyncWarningKey,
} from "@remit/data-ports";
import { deriveSyncWarningId } from "@remit/data-ports/id";
import { SYNC_WARNING_SURFACE_ATTEMPTS } from "@remit/data-ports/sync-warning-state";
import { SyncWarningStage } from "@remit/domain-enums";
import {
	and,
	count,
	desc,
	eq,
	exists,
	gte,
	lt,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { WriteBatch } from "../batch.js";
import { chunkRows } from "../bound-parameters.js";
import type { RepositoryDb, SqliteStore } from "../db.js";
import { mailboxTable } from "../schema/i4-mailbox.js";
import { syncWarningTable } from "../schema/sync-warning.js";
import { messageTable } from "../schema.js";
import { inList } from "./in-list.js";
import { isFolderHere } from "./still-there.js";

type DB = RepositoryDb;

export class SyncWarningRepo implements ISyncWarningRepository {
	private readonly db: DB;
	private readonly batch: WriteBatch;
	private readonly maxBoundParameters: number;

	constructor(store: SqliteStore<Record<string, unknown>>) {
		this.db = store.db;
		this.batch = store.batch;
		this.maxBoundParameters = store.maxBoundParameters;
	}

	listByMailboxId = async (mailboxId: string): Promise<SyncWarningItem[]> =>
		this.db
			.select()
			.from(syncWarningTable)
			.where(eq(syncWarningTable.mailboxId, mailboxId));

	listSurfacedByAccountConfigId = async (
		accountConfigId: string,
		minAttempts: number,
		limit: number,
	): Promise<SurfacedSyncWarnings> => {
		const rowAtUid = this.db
			.select({ messageId: messageTable.messageId })
			.from(messageTable)
			.where(
				and(
					eq(messageTable.mailboxId, syncWarningTable.mailboxId),
					eq(messageTable.uid, syncWarningTable.uid),
				),
			);
		const surfaced = and(
			eq(syncWarningTable.accountConfigId, accountConfigId),
			gte(syncWarningTable.attempts, minAttempts),
			or(ne(syncWarningTable.stage, SyncWarningStage.Body), exists(rowAtUid)),
		);
		const items = await this.db
			.select()
			.from(syncWarningTable)
			.where(surfaced)
			.orderBy(desc(syncWarningTable.createdAt))
			.limit(limit);
		const [{ total }] = await this.db
			.select({ total: count() })
			.from(syncWarningTable)
			.where(surfaced);
		return { items, total };
	};

	recordFailures = async (keys: SyncWarningKey[]): Promise<void> => {
		if (keys.length === 0) return;
		await this.batch([
			...this.rowsOf(keys, 1).map((slice) =>
				this.db
					.insert(syncWarningTable)
					.values(slice)
					.onConflictDoUpdate({
						target: syncWarningTable.syncWarningId,
						set: { attempts: sql`${syncWarningTable.attempts} + 1` },
					}),
			),
			this.deleteOfGoneFolders(keys),
		]);
	};

	claimRetry = async (
		keys: SyncWarningKey[],
		lostBefore: number,
	): Promise<SyncWarningItem[]> => {
		const claims = this.rowsOf(keys, 0, 3).map((slice) =>
			this.db
				.insert(syncWarningTable)
				.values(slice)
				.onConflictDoUpdate({
					target: syncWarningTable.syncWarningId,
					set: { attempts: 0, createdAt: sql`excluded.created_at` },
					setWhere: or(
						gte(syncWarningTable.attempts, SYNC_WARNING_SURFACE_ATTEMPTS),
						lt(syncWarningTable.createdAt, lostBefore),
					),
				})
				.returning(),
		);
		const claimed = await this.batch([
			...claims,
			this.deleteOfGoneFolders(keys),
		]);
		return (claimed.slice(0, claims.length) as SyncWarningItem[][]).flat();
	};

	/** A folder goes with its warnings, so none may come after that. */
	private deleteOfGoneFolders(keys: SyncWarningKey[]) {
		return this.db.delete(syncWarningTable).where(
			and(
				inList(syncWarningTable.mailboxId, [
					...new Set(keys.map((key) => key.mailboxId)),
				]),
				notExists(
					this.db
						.select({ mailboxId: mailboxTable.mailboxId })
						.from(mailboxTable)
						.where(
							and(
								eq(mailboxTable.mailboxId, syncWarningTable.mailboxId),
								isFolderHere,
							),
						),
				),
			),
		);
	}

	/**
	 * New rows for these keys, in slices that each fit one statement together with
	 * the parameters that it binds besides the rows.
	 */
	private rowsOf(
		keys: SyncWarningKey[],
		attempts: number,
		reservedParameters = 0,
	): SyncWarningItem[][] {
		const createdAt = Date.now();
		return chunkRows(
			syncWarningTable,
			keys.map((key) => ({
				syncWarningId: deriveSyncWarningId(
					key.accountId,
					key.mailboxId,
					key.uidValidity,
					key.uid,
					key.stage,
				),
				...key,
				attempts,
				createdAt,
			})),
			this.maxBoundParameters,
			reservedParameters,
		);
	}

	deleteMany = async (syncWarningIds: string[]): Promise<void> => {
		if (syncWarningIds.length === 0) return;
		await this.db
			.delete(syncWarningTable)
			.where(inList(syncWarningTable.syncWarningId, syncWarningIds));
	};
}
