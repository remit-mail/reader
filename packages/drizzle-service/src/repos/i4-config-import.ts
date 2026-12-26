import {
	type ConfigImportItem,
	type ConfigImportUnresolvedRefItem,
	type CreateConfigImportInput,
	FILTER_NO_ACTION,
	type IConfigImportRepository,
	type PendingConfigImportRefs,
} from "@remit/data-ports";
import { AccountOvertakenError } from "@remit/data-ports/errors";
import { ConfigImportState } from "@remit/domain-enums";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { accountTable } from "../schema/i4-account-config.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { holdsRef, isRef, swapRefs } from "./config-import-refs.js";
import { keptConfigExists } from "./still-there.js";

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
	constructor(private db: DB) {}

	/** The write itself looks the accounts up, so a removal can't end in between. */
	async create(
		input: CreateConfigImportInput,
		heldAccountIds: readonly string[],
	): Promise<ConfigImportItem> {
		const now = Date.now();
		const values: typeof configImportTable.$inferSelect = {
			importId: randomId(),
			accountConfigId: input.accountConfigId,
			schemaVersion: input.schemaVersion,
			state: input.state ?? ConfigImportState.Pending,
			document: input.document,
			unresolvedRefs: input.unresolvedRefs,
			createdAt: now,
			completedAt: input.completedAt ?? 0,
			updatedAt: now,
		};
		const columns = Object.entries(getColumns(configImportTable)).map(
			([name, column]) =>
				sql.param(values[name as keyof typeof values], column),
		);
		const [row] = await this.db
			.insert(configImportTable)
			.select(
				sql`select ${sql.join(columns, sql`, `)} where ${keptConfigExists(this.db, input.accountConfigId)} and not exists (
					select 1 from json_each(${JSON.stringify(heldAccountIds)}) as held
					where held.value not in (
						select ${accountTable.accountId} from ${accountTable}
						where ${accountTable.deletedAt} is null
					)
				)`,
			)
			.returning();
		if (!row) throw new AccountOvertakenError();
		return rowToConfigImport(row);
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

	async addRefs(
		importId: string,
		refs: readonly ConfigImportUnresolvedRefItem[],
	): Promise<void> {
		if (refs.length === 0) return;
		await this.db
			.update(configImportTable)
			.set(swapRefs(null, refs))
			.where(eq(configImportTable.importId, importId));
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
