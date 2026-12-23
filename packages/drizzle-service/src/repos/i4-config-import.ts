import {
	type ConfigImportItem,
	type ConfigImportUnresolvedRefItem,
	FILTER_NO_ACTION,
	type IConfigImportRepository,
	type PendingConfigImportRefs,
	type StartConfigImportInput,
} from "@remit/data-ports";
import { ImportTakenOverError } from "@remit/data-ports/errors";
import { ConfigImportState } from "@remit/domain-enums";
import { and, desc, eq, ne, notExists, sql } from "drizzle-orm";
import type { WriteBatch } from "../batch.js";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { configImportTable } from "../schema/i4-config-import.js";
import {
	holdsRef,
	isRef,
	isRunning,
	stopWith,
	swapRefs,
} from "./config-import-refs.js";
import { rowWhere } from "./row-where.js";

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

export class ConfigImportRepo implements IConfigImportRepository {
	constructor(
		private db: DB,
		private batch: WriteBatch,
	) {}

	/**
	 * One batch, so two starts at once cannot both find nothing running. It stops
	 * the import that never answered, inserts this one if none runs, and
	 * otherwise questions the one that does.
	 */
	async start(input: StartConfigImportInput): Promise<ConfigImportItem | null> {
		const now = Date.now();
		const importId = randomId();
		const ofConfig = eq(
			configImportTable.accountConfigId,
			input.accountConfigId,
		);
		const [, [row]] = await this.batch([
			this.db
				.update(configImportTable)
				.set(stopWith([]))
				.where(
					and(
						ofConfig,
						eq(configImportTable.state, ConfigImportState.Questioned),
					),
				),
			this.db
				.insert(configImportTable)
				.select(
					rowWhere(
						configImportTable,
						{
							importId,
							accountConfigId: input.accountConfigId,
							schemaVersion: input.schemaVersion,
							state: ConfigImportState.Running,
							document: input.document,
							unresolvedRefs: [],
							createdAt: now,
							completedAt: 0,
							updatedAt: now,
						},
						notExists(
							this.db
								.select({ held: sql`1` })
								.from(configImportTable)
								.where(and(ofConfig, isRunning)),
						),
					),
				)
				.returning(),
			this.db
				.update(configImportTable)
				.set({ state: ConfigImportState.Questioned, updatedAt: now })
				.where(
					and(ofConfig, isRunning, ne(configImportTable.importId, importId)),
				),
		] as const);
		return row ? rowToConfigImport(row) : null;
	}

	async keepRunning(importId: string): Promise<void> {
		const rows = await this.db
			.update(configImportTable)
			.set({ state: ConfigImportState.Running, updatedAt: Date.now() })
			.where(and(eq(configImportTable.importId, importId), isRunning))
			.returning({ importId: configImportTable.importId });
		if (rows.length === 0) throw new ImportTakenOverError();
	}

	async end(
		importId: string,
		refs: readonly ConfigImportUnresolvedRefItem[],
	): Promise<void> {
		await this.db
			.update(configImportTable)
			.set(stopWith(refs))
			.where(and(eq(configImportTable.importId, importId), isRunning));
	}

	async discard(importId: string): Promise<void> {
		await this.db
			.delete(configImportTable)
			.where(and(eq(configImportTable.importId, importId), isRunning));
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
					ne(configImportTable.state, ConfigImportState.Complete),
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
