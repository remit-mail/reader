import type {
	CreateLabelInput,
	ILabelRepository,
	LabelItem,
	ResultList,
	UpdateLabelInput,
} from "@remit/data-ports";
import { decodeToken } from "@remit/data-ports/continuation-token";
import { ImportTakenOverError } from "@remit/data-ports/errors";
import { and, asc, eq, gt, or } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { NotFoundError } from "../error.js";
import { randomId } from "../id.js";
import { resultList } from "../pagination.js";
import { labelTable } from "../schema.js";
import { importRuns } from "./config-import-refs.js";
import { rowWhere } from "./row-where.js";

type DB = RepositoryDb;

const normalize = (name: string): string => name.trim().toLowerCase();

function rowToLabel(row: typeof labelTable.$inferSelect): LabelItem {
	return {
		labelId: row.labelId,
		accountConfigId: row.accountConfigId,
		name: row.name,
		normalizedName: row.normalizedName,
		color: row.color,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export class LabelRepo implements ILabelRepository {
	constructor(private db: DB) {}

	async create(
		input: CreateLabelInput,
		runningImportId?: string,
	): Promise<LabelItem> {
		const now = Date.now();
		const values: typeof labelTable.$inferInsert = {
			labelId: randomId(),
			accountConfigId: input.accountConfigId,
			name: input.name,
			normalizedName: normalize(input.name),
			color: input.color ?? "Default",
			createdAt: now,
			updatedAt: now,
		};
		const insert = this.db.insert(labelTable);
		const [row] = await (runningImportId === undefined
			? insert.values(values)
			: insert.select(
					rowWhere(labelTable, values, importRuns(this.db, runningImportId)),
				)
		).returning();
		if (!row) throw new ImportTakenOverError();
		return rowToLabel(row);
	}

	async get(accountConfigId: string, labelId: string): Promise<LabelItem> {
		const [row] = await this.db
			.select()
			.from(labelTable)
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					eq(labelTable.labelId, labelId),
				),
			);
		if (!row) {
			throw new NotFoundError(`Label not found: ${labelId}`);
		}
		return rowToLabel(row);
	}

	async update(
		accountConfigId: string,
		labelId: string,
		input: UpdateLabelInput,
	): Promise<LabelItem> {
		const patch =
			input.name !== undefined
				? { ...input, normalizedName: normalize(input.name) }
				: input;
		const [row] = await this.db
			.update(labelTable)
			.set({ ...patch, updatedAt: Date.now() })
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					eq(labelTable.labelId, labelId),
				),
			)
			.returning();
		if (!row) {
			throw new NotFoundError(`Label not found: ${labelId}`);
		}
		return rowToLabel(row);
	}

	async delete(accountConfigId: string, labelId: string): Promise<void> {
		await this.db
			.delete(labelTable)
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					eq(labelTable.labelId, labelId),
				),
			);
	}

	async listByAccountConfig(accountConfigId: string): Promise<LabelItem[]> {
		const rows = await this.db
			.select()
			.from(labelTable)
			.where(eq(labelTable.accountConfigId, accountConfigId))
			.orderBy(labelTable.createdAt);
		return rows.map(rowToLabel);
	}

	/**
	 * A single signed page of an account config's labels (issue #26), mirroring
	 * `FilterRepo.listPageByAccountConfig`: a `(createdAt, labelId)` keyset
	 * cursor that round-trips through `continuationToken`.
	 */
	async listPageByAccountConfig(
		accountConfigId: string,
		options?: { limit?: number; continuationToken?: string },
	): Promise<ResultList<LabelItem>> {
		const limit = options?.limit ?? 100;
		const cursor = options?.continuationToken
			? decodeToken(options.continuationToken)
			: undefined;
		const after = cursor
			? {
					createdAt: cursor.createdAt as number,
					labelId: cursor.labelId as string,
				}
			: undefined;

		const rows = await this.db
			.select()
			.from(labelTable)
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					after
						? or(
								gt(labelTable.createdAt, after.createdAt),
								and(
									eq(labelTable.createdAt, after.createdAt),
									gt(labelTable.labelId, after.labelId),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(labelTable.createdAt), asc(labelTable.labelId))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const items = rows.slice(0, limit).map(rowToLabel);
		const lastItem = items[items.length - 1];
		return resultList(
			items,
			limit,
			hasMore && lastItem
				? { createdAt: lastItem.createdAt, labelId: lastItem.labelId }
				: undefined,
		);
	}

	async listInIdOrder(
		accountConfigId: string,
		{ after, limit }: { after?: string; limit: number },
	): Promise<LabelItem[]> {
		const rows = await this.db
			.select()
			.from(labelTable)
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					after === undefined ? undefined : gt(labelTable.labelId, after),
				),
			)
			.orderBy(asc(labelTable.labelId))
			.limit(limit);
		return rows.map(rowToLabel);
	}

	async findByNormalizedName(
		accountConfigId: string,
		normalizedName: string,
	): Promise<LabelItem | null> {
		const [row] = await this.db
			.select()
			.from(labelTable)
			.where(
				and(
					eq(labelTable.accountConfigId, accountConfigId),
					eq(labelTable.normalizedName, normalize(normalizedName)),
				),
			);
		return row ? rowToLabel(row) : null;
	}
}
