import {
	type ConfigImportItem,
	type ConfigImportRun,
	type ConfigImportUnresolvedRefItem,
	FILTER_NO_ACTION,
	type IConfigImportRepository,
	type PendingConfigImportRefs,
	type StartConfigImportInput,
} from "@remit/data-ports";
import { ImportTakenOverError } from "@remit/data-ports/errors";
import { ConfigImportState } from "@remit/domain-enums";
import { and, desc, eq, exists, ne, sql } from "drizzle-orm";
import type { BatchResponse } from "drizzle-orm/batch";
import type { SqliteBatchItem, WriteBatch } from "../batch.js";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { configImportTable } from "../schema/i4-config-import.js";
import {
	holdsRef,
	isRef,
	isRunning,
	QUESTIONED,
	RUNNING,
	stopWith,
	swapRefs,
} from "./config-import-refs.js";

type DB = RepositoryDb;

type StoredRef = Omit<ConfigImportUnresolvedRefItem, "mailboxId"> & {
	mailboxId?: string;
};

const isStoredRef = (value: unknown): value is StoredRef =>
	typeof value === "object" &&
	value !== null &&
	"kind" in value &&
	"accountId" in value &&
	"folderPath" in value &&
	"target" in value;

const refsOf = (value: unknown): ConfigImportUnresolvedRefItem[] => {
	if (!Array.isArray(value) || !value.every(isStoredRef)) {
		throw new Error(
			"config_import.unresolved_refs is not a list of folder references",
		);
	}
	return value.map((ref) => ({
		...ref,
		mailboxId: ref.mailboxId ?? FILTER_NO_ACTION,
	}));
};

function rowToConfigImport(
	row: typeof configImportTable.$inferSelect,
): ConfigImportItem {
	return {
		importId: row.importId,
		accountConfigId: row.accountConfigId,
		schemaVersion: row.schemaVersion,
		state: row.state as ConfigImportItem["state"],
		document: row.document as ConfigImportItem["document"],
		unresolvedRefs: refsOf(row.unresolvedRefs),
		createdAt: row.createdAt,
		completedAt: row.completedAt,
		updatedAt: row.updatedAt,
	};
}

/**
 * The guard below is the only write that can empty `completed_at`, so this is a
 * batch that was refused because another import took over.
 */
const isTakenOver = (error: unknown): boolean =>
	error instanceof Error &&
	(error.message.includes(
		"NOT NULL constraint failed: config_import.completed_at",
	) ||
		isTakenOver(error.cause));

export class ConfigImportRepo implements IConfigImportRepository {
	constructor(
		private db: DB,
		private batch: WriteBatch,
		private storesOn: (batch: WriteBatch) => ConfigImportRun["stores"],
	) {}

	/**
	 * One batch, so two starts at once cannot both find nothing running. It stops
	 * the import that never answered, inserts this one, takes it out again when
	 * another one runs, and then questions that one.
	 */
	async start(input: StartConfigImportInput): Promise<ConfigImportRun | null> {
		const now = Date.now();
		const importId = randomId();
		const ofConfig = eq(
			configImportTable.accountConfigId,
			input.accountConfigId,
		);
		const isOther = and(
			ofConfig,
			isRunning,
			ne(configImportTable.importId, importId),
		);
		const other = this.db
			.select({ held: sql`1` })
			.from(configImportTable)
			.where(isOther);
		const [, , refused] = await this.batch([
			this.db
				.update(configImportTable)
				.set(stopWith([]))
				.where(and(ofConfig, eq(configImportTable.completedAt, QUESTIONED))),
			this.db.insert(configImportTable).values({
				importId,
				accountConfigId: input.accountConfigId,
				schemaVersion: input.schemaVersion,
				state: ConfigImportState.Complete,
				document: input.document,
				unresolvedRefs: [],
				createdAt: now,
				completedAt: RUNNING,
				updatedAt: now,
			}),
			this.db
				.delete(configImportTable)
				.where(and(eq(configImportTable.importId, importId), exists(other)))
				.returning({ importId: configImportTable.importId }),
			this.db
				.update(configImportTable)
				.set({ completedAt: QUESTIONED, updatedAt: now })
				.where(isOther),
		] as const);
		return refused.length > 0 ? null : this.runOf(importId);
	}

	private runOf(importId: string): ConfigImportRun {
		const guarded = this.whileRunning(importId);
		const isThisRun = and(eq(configImportTable.importId, importId), isRunning);
		return {
			importId,
			stores: this.storesOn(guarded),
			keepRunning: async () => {
				await guarded([]);
			},
			end: async (refs) => {
				const ended = await this.db
					.update(configImportTable)
					.set(stopWith(refs))
					.where(isThisRun)
					.returning({ importId: configImportTable.importId });
				if (ended.length === 0) throw new ImportTakenOverError();
			},
			discard: async () => {
				await this.db.delete(configImportTable).where(isThisRun);
			},
		};
	}

	/**
	 * A batch that commits only while the import runs, and answers a question
	 * asked of it. The first statement empties a column that cannot be empty once
	 * another import took over, which rolls back everything after it.
	 */
	private whileRunning(importId: string): WriteBatch {
		return async <T extends readonly SqliteBatchItem[]>(items: T) => {
			const guard = this.db
				.update(configImportTable)
				.set({
					completedAt: sql`iif(${isRunning}, ${RUNNING}, null)`,
					updatedAt: Date.now(),
				})
				.where(eq(configImportTable.importId, importId));
			const [, ...results] = await this.batch([guard, ...items]).catch(
				(error: unknown) => {
					throw isTakenOver(error) ? new ImportTakenOverError() : error;
				},
			);
			return results as BatchResponse<T>;
		};
	}

	async get(importId: string): Promise<ConfigImportItem> {
		const [row] = await this.db
			.select()
			.from(configImportTable)
			.where(eq(configImportTable.importId, importId));
		if (!row) throw new NotFoundError(`ConfigImport not found: ${importId}`);
		return rowToConfigImport(row);
	}

	async listByAccountConfig(
		accountConfigId: string,
	): Promise<ConfigImportItem[]> {
		const rows = await this.db
			.select()
			.from(configImportTable)
			.where(eq(configImportTable.accountConfigId, accountConfigId))
			.orderBy(desc(configImportTable.createdAt));
		return rows.map(rowToConfigImport);
	}

	async listPendingRefs(
		accountConfigId: string,
	): Promise<PendingConfigImportRefs[]> {
		const rows = await this.db
			.select({
				importId: configImportTable.importId,
				unresolvedRefs: configImportTable.unresolvedRefs,
			})
			.from(configImportTable)
			.where(
				and(
					eq(configImportTable.accountConfigId, accountConfigId),
					eq(configImportTable.state, ConfigImportState.Pending),
				),
			)
			.orderBy(desc(configImportTable.createdAt));
		return rows.map((row) => ({
			importId: row.importId,
			unresolvedRefs: refsOf(row.unresolvedRefs),
		}));
	}

	async replaceRef(
		importId: string,
		ref: ConfigImportUnresolvedRefItem,
		next: ConfigImportUnresolvedRefItem | null,
	): Promise<void> {
		await this.db
			.update(configImportTable)
			.set(swapRefs(isRef(ref), next === null ? [] : [next]))
			.where(
				and(eq(configImportTable.importId, importId), holdsRef(isRef(ref))),
			);
	}
}
