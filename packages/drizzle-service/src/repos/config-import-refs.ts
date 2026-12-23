import type { ConfigImportUnresolvedRefItem } from "@remit/data-ports";
import { ConfigImportRefKind, ConfigImportState } from "@remit/domain-enums";
import { and, eq, exists, lt, type SQL, sql } from "drizzle-orm";
import type { RepositoryDb } from "../db.js";
import { configImportTable } from "../schema/i4-config-import.js";

const refs = sql`json_each(${configImportTable.unresolvedRefs}) as ref`;

/** Matches one entry of an import's references, whatever else the list holds. */
export const isRef = (
	ref: Pick<ConfigImportUnresolvedRefItem, "kind" | "target"> &
		Partial<ConfigImportUnresolvedRefItem>,
): SQL =>
	sql.join(
		(["kind", "target", "accountId", "folderPath"] as const)
			.filter((field) => ref[field] !== undefined)
			.map(
				(field) =>
					sql`json_extract(ref.value, ${`$.${field}`}) = ${ref[field]}`,
			),
		sql` and `,
	);

export const isFilterRef = (filterId: string): SQL =>
	isRef({ kind: ConfigImportRefKind.FilterAction, target: filterId });

export const holdsRef = (match: SQL): SQL =>
	sql`exists (select 1 from ${refs} where ${match})`;

/** What `completed_at` holds while an import still writes. */
export const RUNNING = -1;
/** The same, once a second import was refused since its last write. */
export const QUESTIONED = -2;

export const isRunning = lt(configImportTable.completedAt, 0);

export const importRuns = (db: RepositoryDb, importId: string): SQL =>
	exists(
		db
			.select({ held: sql`1` })
			.from(configImportTable)
			.where(and(eq(configImportTable.importId, importId), isRunning)),
	);

const changeRefs = (
	match: SQL | null,
	added: readonly ConfigImportUnresolvedRefItem[],
) => {
	const now = Date.now();
	const next = sql`(select json_group_array(json(value)) from (select ref.value as value from ${refs} where not (${match ?? sql`false`}) union all select value from json_each(${JSON.stringify(added)})))`;
	const isEmpty = sql`json_array_length(${next}) = 0`;
	return {
		unresolvedRefs: next,
		state: sql`iif(${isEmpty}, ${ConfigImportState.Complete}, ${ConfigImportState.Pending})`,
		completedAt: sql`iif(${isEmpty}, ${now}, 0)`,
		updatedAt: now,
	};
};

/**
 * The columns that take the matching references out of an import and put `added`
 * in, computed from the list as stored when the write runs. An import is
 * Complete exactly when it holds none, and one that runs keeps running.
 */
export const swapRefs = (
	match: SQL | null,
	added: readonly ConfigImportUnresolvedRefItem[],
) => {
	const { completedAt, ...changed } = changeRefs(match, added);
	return {
		...changed,
		completedAt: sql`iif(${isRunning}, ${configImportTable.completedAt}, ${completedAt})`,
	};
};

/** The columns that stop an import, with `added` put to what it waits for. */
export const stopWith = (added: readonly ConfigImportUnresolvedRefItem[]) =>
	changeRefs(null, added);
