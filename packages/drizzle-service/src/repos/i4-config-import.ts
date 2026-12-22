import {
	type ConfigImportItem,
	type ConfigImportUnresolvedRefItem,
	type CreateConfigImportInput,
	FILTER_NO_ACTION,
	type IConfigImportRepository,
	type PendingConfigImportRefs,
} from "@remit/data-ports";
import { ConfigImportState } from "@remit/domain-enums";
import { and, desc, eq } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { configImportTable } from "../schema/i4-config-import.js";
import { holdsRef, isRef, swapRefs } from "./config-import-refs.js";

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

	async create(input: CreateConfigImportInput): Promise<ConfigImportItem> {
		const now = Date.now();
		const [row] = await this.db
			.insert(configImportTable)
			.values({
				importId: randomId(),
				accountConfigId: input.accountConfigId,
				schemaVersion: input.schemaVersion,
				state: input.state ?? "Pending",
				document: input.document as never,
				unresolvedRefs: input.unresolvedRefs as never,
				createdAt: now,
				completedAt: input.completedAt ?? 0,
				updatedAt: now,
			})
			.returning();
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
