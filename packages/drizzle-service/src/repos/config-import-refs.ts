import type { ConfigImportUnresolvedRefItem } from "@remit/data-ports";
import { ConfigImportRefKind, ConfigImportState } from "@remit/domain-enums";
import { type SQL, sql } from "drizzle-orm";
import { accountTable } from "../schema/i4-account-config.js";
import { configImportTable } from "../schema/i4-config-import.js";

const refs = sql`json_each(${configImportTable.unresolvedRefs}) as ref`;

/** Matches the entries of an import's references that hold the given fields. */
export const isRef = (ref: Partial<ConfigImportUnresolvedRefItem>): SQL =>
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

/**
 * The columns that take the matching references out of an import and put `added`
 * in, computed from the list as stored when the write runs. An import is
 * Complete exactly when it holds none. A reference to an account whose row is gone
 * is left out: nothing would take it out again.
 */
export const swapRefs = (
	match: SQL | null,
	added: readonly ConfigImportUnresolvedRefItem[],
) => {
	const now = Date.now();
	const next = sql`(select json_group_array(json(value)) from (select ref.value as value from ${refs} where not (${match ?? sql`false`}) union all select value from json_each(${JSON.stringify(added)}) where value->>'accountId' in (select ${accountTable.accountId} from ${accountTable})))`;
	const isEmpty = sql`json_array_length(${next}) = 0`;
	return {
		unresolvedRefs: next,
		state: sql`iif(${isEmpty}, ${ConfigImportState.Complete}, ${ConfigImportState.Pending})`,
		completedAt: sql`iif(${isEmpty}, ${now}, 0)`,
		updatedAt: now,
	};
};
